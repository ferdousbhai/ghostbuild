import * as z from 'zod/mini';
import { ACCOUNT_RUNTIME_MAX_PATH_LENGTH } from '@cloudchef/account-runtime/protocol';
import { readOnlyDb, type D1ReadClient } from '~/lib/.server/d1-read';
import { fetchAccountRuntime, type AccountRuntimeTarget } from '~/lib/.server/hosting';
import { publicOrigin } from '~/lib/.server/public-origin';
import { isSecretFilePath } from '~/lib/.server/cloudflare/secret-scanner';
import { secretFileRefusal } from '~/lib/.server/cloudflare/git-proxy';
import { DEFAULT_WORKER_LOG_LIMIT, MAX_WORKER_LOG_LIMIT } from '~/lib/.server/cloudflare/user-account-api';
import {
  findAccessibleProject,
  findReadableProject,
  listAllAccessibleProjects,
  type Project,
} from '~/lib/cloudflare/data/org-projects.server';
import { applyTextEdit } from '~/lib/text-edit';
import { listExploreProjects } from '~/lib/cloudflare/data/posts.server';
import {
  findProjectDeployment,
  KEPT_DEPLOYMENTS,
  latestDeployments,
  latestProductionDeployments,
} from '~/lib/cloudflare/data/project-deployments.server';
import { abortableSleep } from '~/lib/abortable-sleep';
import { bytesToBase64Url, base64UrlToBytes } from '~/lib/hex-digest';
import type { ShowcaseCursor } from '~/lib/showcase';
import { zipStream } from '~/lib/zip-archive';
import {
  accountRuntimeFor,
  commandLineCopyProjectAction,
  commandLineCreateProjectAction,
  commandLineRenameAction,
  commandLineRerunAction,
  commandLineVisibilityAction,
  readerRuntime,
  tokenUser,
} from './command-line';
import { MCP_SCOPE, mcpCorsHeaders, mcpOptionsAction } from './mcp-oauth';
import { deleteManagedProject } from './project-deletion';
import {
  commandLineBranchDeleteAction,
  commandLineBranchesAction,
  commandLineDomainsAddAction,
  commandLineDomainsDeleteAction,
  commandLineDomainsListAction,
  commandLineLogsAction,
  commandLineSecretsDeleteAction,
  commandLineSecretsListAction,
  commandLineSecretsSetAction,
  commandLineSharesAction,
  commandLineSharesAddAction,
  commandLineSharesRemoveAction,
  commandLineThreadCreateAction,
  commandLineThreadReplyAction,
  commandLineThreadsAction,
  commandLineThreadStateAction,
  readProjectHealth,
} from './project-operations';

const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const DEFAULT_PROTOCOL_VERSION = '2025-06-18';
const MAX_DEPLOY_WAIT_SECONDS = 25;
const DEPLOY_WAIT_POLL_MS = 1_500;
const INLINE_DEPLOY_WAIT_MS = 2_500;
const INLINE_DEPLOY_POLL_MS = 500;
const AUTO_FAILURE_LOG_MAX_CHARS = 12_000;
const IN_PROGRESS_DEPLOY_STATES = new Set(['queued', 'building', 'deploying']);
const SERVER_INFO = {
  name: 'ghostbuild',
  title: 'GhostBuild',
  version: '1.0.0',
} as const;

const SERVER_INSTRUCTIONS = [
  'GhostBuild (https://ghostbuild.dev) stores code projects and ships web apps live automatically on https://<app>.ghostbuild.dev.',
  'Use plain everyday language with the user: say project (not repo), remix (not fork), ship/put live (not deploy), and comments (not issues).',
  'To orient on an existing project in one step, call inspect_project(project, what="overview") — it returns the file tree, key config files, and latest deploy state together.',
  'Commit changes straight to main by default — pushing or editing main ships live immediately, and manage_project(action="restore_version") rolls back main cleanly if anything breaks. Only use a separate branch when the user explicitly asks for a preview.',
  'For existing files, prefer search_files + read_file (pass paths=[...] to read up to 10 files in one call, or startLine/endLine for large files) + edit_files (surgical search-and-replace) over rewriting entire files with push_files.',
  'After create_project (with files), edit_files, or push_files, if liveUrl is not yet present, call get_deploy_status(project, commit, waitSeconds=20) to wait for the live URL or inspect any build error.',
  'Use inspect_project for read-only lookups (overview, commits, commit_diff, branches, secrets, domains, health, threads, shares).',
  'Never commit .env files, private keys, or API secrets into project files; use manage_project(action="set_secret") instead.',
  'Always ask the user for confirmation before making a project public, restoring an older version, or deleting a project.',
].join('\n');

const NO_STORE = { 'cache-control': 'no-store' } as const;

type ToolAnnotations = {
  title: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

type JsonSchemaProperty = {
  type: 'string' | 'boolean' | 'integer' | 'array' | 'object';
  description: string;
  enum?: readonly string[];
  items?: {
    type: 'string' | 'object';
    properties?: Record<string, { type: string; description: string; enum?: readonly string[] }>;
    required?: readonly string[];
  };
};

type McpToolDefinition = {
  name: string;
  description: string;
  annotations: ToolAnnotations;
  inputSchema: {
    type: 'object';
    properties: Record<string, JsonSchemaProperty>;
    required?: readonly string[];
  };
};

const MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'list_projects',
    description:
      'List your GhostBuild projects (or public projects on Explore when public=true). Returns project ref (owner/slug), live URL, project page URL, git URL, visibility, and latest deploy state.',
    annotations: { title: 'List projects', readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        public: {
          type: 'boolean',
          description: 'When true, lists public projects from Explore instead of your own projects.',
        },
        query: {
          type: 'string',
          description: 'Optional case-insensitive filter by project name or owner/slug.',
        },
        cursor: {
          type: 'string',
          description: 'Optional pagination cursor returned as nextCursor when listing public projects.',
        },
      },
    },
  },
  {
    name: 'create_project',
    description:
      'Create a new GhostBuild project. Pass files to commit and ship it live immediately (zero-config index.html, Vite/React/Astro/Vue/Svelte package.json, or ghostbuild.json), or omit files to create an empty project.',
    annotations: { title: 'Create project', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        name: {
          type: 'string',
          description: 'Project name (for example "pomodoro-timer" or "Recipe Book").',
        },
        files: {
          type: 'array',
          description: 'Optional initial files to commit to main and ship immediately.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Relative file path, such as "index.html" or "src/App.tsx".' },
              content: { type: 'string', description: 'UTF-8 text file content.' },
            },
            required: ['path', 'content'],
          },
        },
        visibility: {
          type: 'string',
          enum: ['private', 'public'],
          description: 'Defaults to "private". Ask the user before setting "public".',
        },
      },
      required: ['name'],
    },
  },
  {
    name: 'list_files',
    description:
      'List file paths stored in a GhostBuild project at a branch or commit (defaults to main). Pass prefix to filter to a directory.',
    annotations: { title: 'List project files', readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project reference: "owner/slug", unique project name, or project UUID.',
        },
        ref: {
          type: 'string',
          description: 'Optional branch name or commit SHA (defaults to main).',
        },
        prefix: {
          type: 'string',
          description: 'Optional directory or path prefix filter (for example "src/" or "app/components").',
        },
      },
      required: ['project'],
    },
  },
  {
    name: 'read_file',
    description:
      'Read one text file (path, with optional startLine/endLine) or up to 10 files in a single batch call (paths=[...]) from a GhostBuild project at a branch or commit (defaults to main).',
    annotations: { title: 'Read project file(s)', readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project reference: "owner/slug", unique project name, or project UUID.',
        },
        path: {
          type: 'string',
          description:
            'Relative path of a single file inside the project (for example "index.html" or "src/index.ts").',
        },
        paths: {
          type: 'array',
          description: 'Up to 10 relative file paths to read together in a single call instead of multiple tool turns.',
          items: { type: 'string' },
        },
        ref: {
          type: 'string',
          description: 'Optional branch name or commit SHA (defaults to main).',
        },
        startLine: {
          type: 'integer',
          description: 'Optional 1-based first line to return (single-file path mode only).',
        },
        endLine: {
          type: 'integer',
          description: 'Optional 1-based last line to return, inclusive (single-file path mode only).',
        },
      },
      required: ['project'],
    },
  },
  {
    name: 'search_files',
    description:
      'Search text across a GhostBuild project at a branch or commit (defaults to main). Returns matching file paths, 1-based line numbers, and line snippets.',
    annotations: { title: 'Search project files', readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project reference: "owner/slug", unique project name, or project UUID.',
        },
        query: {
          type: 'string',
          description: 'Text or regular expression to search for.',
        },
        ref: {
          type: 'string',
          description: 'Optional branch name or commit SHA (defaults to main).',
        },
        prefix: {
          type: 'string',
          description: 'Optional directory or path prefix to restrict the search (for example "src/").',
        },
        regex: {
          type: 'boolean',
          description: 'When true, treat query as a regular expression (default false: literal substring match).',
        },
        caseSensitive: {
          type: 'boolean',
          description: 'When true, match case strictly (default false).',
        },
        limit: {
          type: 'integer',
          description: 'Maximum matching lines to return (1-200, default 50).',
        },
      },
      required: ['project', 'query'],
    },
  },
  {
    name: 'edit_files',
    description:
      'Apply surgical search-and-replace edits across one or more existing files in a single commit without rewriting whole files. Commits straight to main by default and ships live automatically.',
    annotations: { title: 'Edit files & ship', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project reference: "owner/slug", unique project name, or project UUID.',
        },
        edits: {
          type: 'array',
          description:
            'Ordered list of search-and-replace edits (1-50). Multiple edits to the same path apply sequentially.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Relative file path inside the project.' },
              oldText: {
                type: 'string',
                description: 'Exact existing text to replace (must match uniquely unless replaceAll=true).',
              },
              newText: { type: 'string', description: 'Replacement text (use "" to delete oldText).' },
              replaceAll: {
                type: 'boolean',
                description: 'When true, replace every occurrence of oldText in the file (default false).',
              },
            },
            required: ['path', 'oldText', 'newText'],
          },
        },
        branch: {
          type: 'string',
          description: 'Target branch (defaults to "main" which ships live immediately).',
        },
        message: {
          type: 'string',
          description: 'Short commit summary describing what changed.',
        },
      },
      required: ['project', 'edits'],
    },
  },
  {
    name: 'push_files',
    description:
      'Commit added, updated, or deleted files to a GhostBuild project. Committing to main builds and ships live automatically; committing to another branch creates an isolated preview URL.',
    annotations: { title: 'Push files & ship', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project reference: "owner/slug", unique project name, or project UUID.',
        },
        files: {
          type: 'array',
          description: 'Files to create or overwrite (untouched files in the project are preserved).',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string', description: 'Relative file path inside the project.' },
              content: {
                type: 'string',
                description: 'File content (UTF-8 by default, or base64 when encoding="base64").',
              },
              encoding: { type: 'string', enum: ['utf8', 'base64'], description: 'Defaults to "utf8".' },
            },
            required: ['path', 'content'],
          },
        },
        deletePaths: {
          type: 'array',
          description: 'Optional relative file paths to remove from the project.',
          items: { type: 'string' },
        },
        branch: {
          type: 'string',
          description:
            'Target branch (defaults to "main" which ships to production; other branches make preview URLs).',
        },
        message: {
          type: 'string',
          description: 'Short commit summary describing what changed.',
        },
      },
      required: ['project'],
    },
  },
  {
    name: 'get_deploy_status',
    description:
      'Check recent builds and live/preview URLs for a GhostBuild project. Pass waitSeconds (up to 25) right after pushing to wait for the build to finish. Failed deploys automatically include the build log tail; pass includeLog=true for the full build log.',
    annotations: { title: 'Check deploy status', readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project reference: "owner/slug", unique project name, or project UUID.',
        },
        includeLog: {
          type: 'boolean',
          description: 'When true, includes the full build log of the newest (or specified) deployment.',
        },
        deploymentId: {
          type: 'string',
          description: 'Optional specific deployment UUID whose status and log to inspect.',
        },
        commit: {
          type: 'string',
          description: 'Optional commit SHA prefix (7-40 hex chars) returned by push_files to wait on.',
        },
        waitSeconds: {
          type: 'integer',
          description: `Optional seconds to wait (0-${MAX_DEPLOY_WAIT_SECONDS}) for an in-progress build to finish before returning.`,
        },
      },
      required: ['project'],
    },
  },
  {
    name: 'get_runtime_logs',
    description: 'Read recent live production runtime logs and errors for a deployed GhostBuild app.',
    annotations: { title: 'Read runtime logs', readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project reference: "owner/slug", unique project name, or project UUID.',
        },
        since: {
          type: 'string',
          description: 'Time window such as "15m", "1h", or "24h" (default "1h").',
        },
        errorsOnly: {
          type: 'boolean',
          description: 'When true, returns only error log entries.',
        },
        limit: {
          type: 'integer',
          description: `Maximum number of log lines (1-${MAX_WORKER_LOG_LIMIT}, default ${DEFAULT_WORKER_LOG_LIMIT}).`,
        },
      },
      required: ['project'],
    },
  },
  {
    name: 'inspect_project',
    description:
      'Read-only inspection of a GhostBuild project: one-shot overview (file tree + key config files + latest deploy), recent commits, commit diff, branches, custom domains, runtime secret names (never values), app safety & health, comment threads, or collaborator shares.',
    annotations: { title: 'Inspect project', readOnlyHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        project: {
          type: 'string',
          description: 'Project reference: "owner/slug", unique project name, or project UUID.',
        },
        what: {
          type: 'string',
          enum: ['overview', 'commits', 'commit_diff', 'branches', 'domains', 'secrets', 'health', 'threads', 'shares'],
          description: 'What read-only metadata to inspect. Use "overview" to orient on a project in one call.',
        },
        ref: {
          type: 'string',
          description: 'Optional branch or commit SHA for what="overview" or "commits" (defaults to main).',
        },
        commit: {
          type: 'string',
          description: 'Commit SHA (7-40 hex chars) required for what="commit_diff".',
        },
        limit: {
          type: 'integer',
          description: 'Optional max items for what="commits" (1-100, default 20) or what="threads" (1-50).',
        },
        threadNumber: {
          type: 'integer',
          description: 'Optional comment thread number for what="threads" to read that thread and all its replies.',
        },
      },
      required: ['project', 'what'],
    },
  },
  {
    name: 'manage_project',
    description:
      'Manage project lifecycle, settings, comments, and sharing: remix, rename, change visibility (ask user before public), manage runtime secrets or custom domains, restore main to a prior commit (ask user first), rerun a failed deploy, delete a non-main branch, manage comment threads or collaborator shares, or permanently delete a project (ALWAYS ask user first).',
    annotations: { title: 'Manage project', readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: [
            'remix',
            'rename',
            'set_visibility',
            'set_secret',
            'delete_secret',
            'add_domain',
            'delete_domain',
            'restore_version',
            'rerun_deploy',
            'delete_branch',
            'create_thread',
            'reply_thread',
            'close_thread',
            'reopen_thread',
            'add_share',
            'remove_share',
            'delete_project',
          ],
          description: 'Operation to perform.',
        },
        project: {
          type: 'string',
          description: 'Project reference: "owner/slug", unique project name, or project UUID.',
        },
        visibility: {
          type: 'string',
          enum: ['private', 'public'],
          description: 'Required for action="set_visibility".',
        },
        name: {
          type: 'string',
          description: 'New project name for action="rename", or optional name for action="remix".',
        },
        secretName: {
          type: 'string',
          description: 'Secret name (e.g. OPENAI_API_KEY) for action="set_secret" or "delete_secret".',
        },
        secretValue: {
          type: 'string',
          description:
            'Secret value for action="set_secret" (stored directly in isolated runtime secrets, never in D1).',
        },
        hostname: {
          type: 'string',
          description: 'Custom domain hostname (e.g. app.example.com) for action="add_domain" or "delete_domain".',
        },
        commit: {
          type: 'string',
          description: 'Commit SHA (7-40 hex chars) to restore main to for action="restore_version".',
        },
        deploymentId: {
          type: 'string',
          description: 'Optional failed deployment UUID for action="rerun_deploy" (defaults to latest failed run).',
        },
        branch: {
          type: 'string',
          description: 'Non-main branch name for action="delete_branch".',
        },
        threadNumber: {
          type: 'integer',
          description: 'Comment thread number for reply_thread, close_thread, or reopen_thread.',
        },
        body: {
          type: 'string',
          description: 'Comment text for action="create_thread" or "reply_thread".',
        },
        closeReason: {
          type: 'string',
          enum: ['done', 'not_planned', 'duplicate'],
          description: 'Optional close reason for action="close_thread" (defaults to "done").',
        },
        shareTarget: {
          type: 'string',
          description: 'Username or email for action="add_share" or "remove_share".',
        },
        shareRole: {
          type: 'string',
          enum: ['edit', 'view'],
          description: 'Access role for action="add_share" (defaults to "edit").',
        },
      },
      required: ['action', 'project'],
    },
  },
];

type JsonRpcId = string | number | null;
type JsonRpcSuccess = { jsonrpc: '2.0'; id: JsonRpcId; result: object };
type JsonRpcError = { jsonrpc: '2.0'; id: JsonRpcId; error: { code: number; message: string } };
type JsonRpcReply = JsonRpcSuccess | JsonRpcError;

type ToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

const jsonRpcIdSchema = z.nullable(z.union([z.string(), z.number()]));
const jsonRpcMessageSchema = z.looseObject({
  jsonrpc: z.literal('2.0'),
  id: z.optional(jsonRpcIdSchema),
  method: z.string(),
  params: z.optional(z.looseObject({})),
});
const jsonRpcBodySchema = z.union([
  jsonRpcMessageSchema,
  z.array(jsonRpcMessageSchema).check(z.minLength(1), z.maxLength(20)),
]);

const initializeParamsSchema = z.looseObject({
  protocolVersion: z.optional(z.string()),
});

const toolCallParamsSchema = z.looseObject({
  name: z.string(),
  arguments: z.optional(z.looseObject({})),
});

const listProjectsArgsSchema = z.looseObject({
  public: z.optional(z.boolean()),
  query: z.optional(z.string()),
  cursor: z.optional(z.string()),
});

const createProjectArgsSchema = z.looseObject({
  name: z.string().check(z.trim(), z.minLength(1), z.maxLength(80)),
  files: z.optional(
    z.array(
      z.strictObject({
        path: z.string().check(z.trim(), z.minLength(1), z.maxLength(ACCOUNT_RUNTIME_MAX_PATH_LENGTH)),
        content: z.string(),
      }),
    ),
  ),
  visibility: z.optional(z.enum(['private', 'public'])),
});

const listFilesArgsSchema = z.looseObject({
  project: z.string().check(z.trim(), z.minLength(1), z.maxLength(200)),
  ref: z.optional(z.string().check(z.trim(), z.maxLength(255))),
  prefix: z.optional(z.string().check(z.trim(), z.maxLength(ACCOUNT_RUNTIME_MAX_PATH_LENGTH))),
});

const readFileArgsSchema = z.looseObject({
  project: z.string().check(z.trim(), z.minLength(1), z.maxLength(200)),
  path: z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(ACCOUNT_RUNTIME_MAX_PATH_LENGTH))),
  paths: z.optional(
    z
      .array(z.string().check(z.trim(), z.minLength(1), z.maxLength(ACCOUNT_RUNTIME_MAX_PATH_LENGTH)))
      .check(z.minLength(1), z.maxLength(10)),
  ),
  ref: z.optional(z.string().check(z.trim(), z.maxLength(255))),
  startLine: z.optional(z.number()),
  endLine: z.optional(z.number()),
});

const searchFilesArgsSchema = z.looseObject({
  project: z.string().check(z.trim(), z.minLength(1), z.maxLength(200)),
  query: z.string().check(z.minLength(1), z.maxLength(200)),
  ref: z.optional(z.string().check(z.trim(), z.maxLength(255))),
  prefix: z.optional(z.string().check(z.trim(), z.maxLength(ACCOUNT_RUNTIME_MAX_PATH_LENGTH))),
  regex: z.optional(z.boolean()),
  caseSensitive: z.optional(z.boolean()),
  limit: z.optional(z.number()),
});

const editFilesArgsSchema = z.looseObject({
  project: z.string().check(z.trim(), z.minLength(1), z.maxLength(200)),
  edits: z
    .array(
      z.strictObject({
        path: z.string().check(z.trim(), z.minLength(1), z.maxLength(ACCOUNT_RUNTIME_MAX_PATH_LENGTH)),
        oldText: z.string().check(z.minLength(1)),
        newText: z.string(),
        replaceAll: z.optional(z.boolean()),
      }),
    )
    .check(z.minLength(1), z.maxLength(50)),
  branch: z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(255))),
  message: z.optional(z.string().check(z.trim(), z.minLength(1))),
});

const pushFilesArgsSchema = z.looseObject({
  project: z.string().check(z.trim(), z.minLength(1), z.maxLength(200)),
  files: z.optional(
    z.array(
      z.strictObject({
        path: z.string().check(z.trim(), z.minLength(1), z.maxLength(ACCOUNT_RUNTIME_MAX_PATH_LENGTH)),
        content: z.string(),
        encoding: z.optional(z.enum(['utf8', 'base64'])),
      }),
    ),
  ),
  deletePaths: z.optional(
    z.array(z.string().check(z.trim(), z.minLength(1), z.maxLength(ACCOUNT_RUNTIME_MAX_PATH_LENGTH))),
  ),
  branch: z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(255))),
  message: z.optional(z.string().check(z.trim(), z.minLength(1))),
});

const deployStatusArgsSchema = z.looseObject({
  project: z.string().check(z.trim(), z.minLength(1), z.maxLength(200)),
  includeLog: z.optional(z.boolean()),
  deploymentId: z.optional(z.uuid()),
  commit: z.optional(z.string().check(z.trim(), z.regex(/^[0-9a-fA-F]{7,40}$/))),
  waitSeconds: z.optional(z.number()),
});

const runtimeLogsArgsSchema = z.looseObject({
  project: z.string().check(z.trim(), z.minLength(1), z.maxLength(200)),
  since: z.optional(z.string().check(z.trim(), z.maxLength(32))),
  errorsOnly: z.optional(z.boolean()),
  limit: z.optional(z.number()),
});

const inspectProjectArgsSchema = z.looseObject({
  project: z.string().check(z.trim(), z.minLength(1), z.maxLength(200)),
  what: z.enum(['overview', 'commits', 'commit_diff', 'branches', 'domains', 'secrets', 'health', 'threads', 'shares']),
  ref: z.optional(z.string().check(z.trim(), z.maxLength(255))),
  commit: z.optional(z.string().check(z.trim(), z.regex(/^[0-9a-fA-F]{7,40}$/))),
  limit: z.optional(z.number()),
  threadNumber: z.optional(z.number()),
});

const manageProjectArgsSchema = z.looseObject({
  action: z.enum([
    'remix',
    'rename',
    'set_visibility',
    'list_secrets',
    'set_secret',
    'delete_secret',
    'add_domain',
    'delete_domain',
    'restore_version',
    'rerun_deploy',
    'delete_branch',
    'create_thread',
    'reply_thread',
    'close_thread',
    'reopen_thread',
    'add_share',
    'remove_share',
    'delete_project',
  ]),
  project: z.string().check(z.trim(), z.minLength(1), z.maxLength(200)),
  visibility: z.optional(z.enum(['private', 'public'])),
  name: z.optional(z.string().check(z.trim(), z.maxLength(80))),
  secretName: z.optional(z.string().check(z.trim(), z.maxLength(128))),
  secretValue: z.optional(z.string()),
  hostname: z.optional(z.string().check(z.trim(), z.maxLength(253))),
  commit: z.optional(z.string().check(z.trim(), z.regex(/^[0-9a-fA-F]{7,40}$/))),
  deploymentId: z.optional(z.uuid()),
  branch: z.optional(z.string().check(z.trim(), z.maxLength(255))),
  threadNumber: z.optional(z.number()),
  body: z.optional(z.string().check(z.trim(), z.minLength(1), z.maxLength(4_000))),
  closeReason: z.optional(z.enum(['done', 'not_planned', 'duplicate'])),
  shareTarget: z.optional(z.string().check(z.trim(), z.maxLength(320))),
  shareRole: z.optional(z.enum(['edit', 'view'])),
});

const runtimeErrorSchema = z.looseObject({ error: z.optional(z.string()) });

function toolOk<T>(payload: T): ToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
  };
}

function toolOkText(text: string): ToolResult {
  return {
    content: [{ type: 'text', text }],
  };
}

function toolError(message: string): ToolResult {
  return {
    content: [{ type: 'text', text: message }],
    isError: true,
  };
}

function projectPageUrl(origin: string, project: Pick<Project, 'id' | 'fullName'>): string {
  return project.fullName ? `${origin}/${project.fullName}` : `${origin}/projects/${project.id}`;
}

function projectGitUrl(origin: string, project: Pick<Project, 'id' | 'fullName'>): string {
  return project.fullName ? `${origin}/${project.fullName}.git` : `${origin}/git/${project.id}.git`;
}

type ResolvedProject = Project & { role: 'edit' | 'view' | 'public' };

async function resolveProjectRef(
  db: D1ReadClient,
  userId: string,
  rawRef: string,
): Promise<{ project: ResolvedProject } | { error: string }> {
  const ref = rawRef.trim();
  if (z.uuid().safeParse(ref).success) {
    const found = await findReadableProject(db, { id: ref }, userId);
    return found ? { project: found } : { error: `Project "${ref}" was not found or you cannot access it.` };
  }
  const slashParts = ref.split('/').filter(Boolean);
  if (slashParts.length === 2) {
    const found = await findReadableProject(
      db,
      { owner: slashParts[0]!.toLowerCase(), slug: slashParts[1]!.toLowerCase() },
      userId,
    );
    return found
      ? { project: found }
      : { error: `Project "${ref}" was not found. Call list_projects to see available projects.` };
  }
  const all = await listAllAccessibleProjects(db, userId);
  const needle = ref.toLowerCase();
  const matches = all.filter(
    (item) =>
      item.name.toLowerCase() === needle ||
      (item.fullName &&
        (item.fullName.toLowerCase() === needle || item.fullName.split('/')[1]?.toLowerCase() === needle)),
  );
  if (matches.length === 1) {
    return { project: matches[0]! };
  }
  if (matches.length > 1) {
    const choices = matches.map((item) => item.fullName ?? item.id).join(', ');
    return { error: `Multiple projects match "${ref}": ${choices}. Specify "owner/slug" instead.` };
  }
  return { error: `No project matched "${ref}". Call list_projects to see your projects.` };
}

async function readErrorMessage(response: Response, fallback: string, origin?: string): Promise<string> {
  const text = await response.text().catch(() => '');
  let message = text.trim().slice(0, 300) || fallback;
  try {
    const parsed = runtimeErrorSchema.safeParse(JSON.parse(text));
    if (parsed.success && parsed.data.error) {
      message = parsed.data.error;
    }
  } catch {
    // Plain text error body
  }
  if (response.status === 402 && origin && !message.includes('/pricing')) {
    return `${message} Upgrade to Starter ($5/mo) at ${origin}/pricing?checkout=starter`;
  }
  return message;
}

/**
 * Checks whether a freshly pushed deploy has already finished (or finishes within ~2.5s for fast static sites).
 * Returns immediately with `null` when no deployment row is tracked yet so unit tests and slow builds never block.
 */
async function waitBrieflyForFastDeploy(
  db: D1Database,
  projectId: string,
  commitPrefix: string | null,
  signal: AbortSignal,
): Promise<{ state: string; liveUrl: string | null; deploymentId: string } | null> {
  const findMatch = (runs: Awaited<ReturnType<typeof latestDeployments>>) => {
    if (commitPrefix) {
      return runs.find((run) => run.commit.toLowerCase().startsWith(commitPrefix)) ?? null;
    }
    return runs[0] ?? null;
  };
  let target = findMatch(await latestDeployments(db, projectId, 3));
  if (!target) {
    return null;
  }
  const deadline = Date.now() + INLINE_DEPLOY_WAIT_MS;
  while (IN_PROGRESS_DEPLOY_STATES.has(target.state) && Date.now() < deadline && !signal.aborted) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    await abortableSleep(Math.min(INLINE_DEPLOY_POLL_MS, remaining), signal);
    const next = findMatch(await latestDeployments(db, projectId, 3));
    if (!next) {
      break;
    }
    target = next;
  }
  return { state: target.state, liveUrl: target.url, deploymentId: target.id };
}

/** Resolves live URL + deploy state after create/edit/push without redundant D1 polling when inline publish settled. */
async function resolvePostWriteDeploy(args: {
  db: D1Database;
  projectId: string;
  commitPrefix: string | null;
  deployable: boolean;
  inlineState?: string | null;
  inlineLiveUrl?: string | null;
  fallbackSiteUrl?: string | null;
  signal: AbortSignal;
}): Promise<{ deployState: string | null; liveUrl: string | null }> {
  const inlineState = args.inlineState ?? null;
  const shouldPoll =
    args.deployable && inlineState !== 'live' && inlineState !== 'building' && inlineState !== 'failed';
  const fastDeploy = shouldPoll
    ? await waitBrieflyForFastDeploy(args.db, args.projectId, args.commitPrefix, args.signal)
    : null;
  const deployState = fastDeploy?.state ?? inlineState;
  const liveUrl =
    inlineState === 'live'
      ? (args.inlineLiveUrl ?? args.fallbackSiteUrl ?? null)
      : fastDeploy?.state === 'live'
        ? (fastDeploy.liveUrl ?? args.fallbackSiteUrl ?? null)
        : null;
  return { deployState, liveUrl };
}

const runtimeBlobItemSchema = z.looseObject({
  path: z.optional(z.string()),
  binary: z.optional(z.boolean()),
  truncated: z.optional(z.boolean()),
  content: z.optional(z.nullable(z.string())),
  size: z.optional(z.number()),
  missing: z.optional(z.boolean()),
});

function formatBatchBlobEntry(path: string, item: z.infer<typeof runtimeBlobItemSchema>) {
  if (item.missing) {
    return { path, missing: true };
  }
  if (item.binary) {
    return {
      path,
      binary: true,
      size: item.size ?? null,
      note: 'Binary file cannot be displayed as UTF-8 text.',
    };
  }
  const content = item.content ?? '';
  return {
    path,
    size: item.size ?? content.length,
    totalLines: content.length === 0 ? 0 : content.split('\n').length,
    truncated: item.truncated ?? false,
    content,
  };
}

function bearerHeaderOf(request: Request): string {
  return request.headers.get('authorization') ?? '';
}

const exploreCursorSchema = z.strictObject({
  updatedAt: z.int().check(z.nonnegative()),
  id: z.string().check(z.minLength(1), z.maxLength(128)),
});

function encodeExploreCursor(cursor: ShowcaseCursor): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify({ updatedAt: cursor.updatedAt, id: cursor.id })));
}

function decodeExploreCursor(raw: string): ShowcaseCursor | null {
  try {
    const parsed = exploreCursorSchema.safeParse(JSON.parse(new TextDecoder().decode(base64UrlToBytes(raw))));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

async function handleListProjects(
  args: z.infer<typeof listProjectsArgsSchema>,
  context: { request: Request; env: Env; userId: string },
): Promise<ToolResult> {
  const origin = publicOrigin(context.request);
  const needle = args.query?.trim().toLowerCase() ?? '';
  const readDb = readOnlyDb(context.env.DB);
  if (args.public) {
    const cursor = args.cursor ? decodeExploreCursor(args.cursor) : null;
    if (args.cursor && !cursor) {
      return toolError('Invalid cursor. Pass the nextCursor value returned by a previous list_projects call.');
    }
    const page = await listExploreProjects(readDb, {
      sort: 'latest',
      viewerId: context.userId,
      query: args.query ?? null,
      cursor,
    });
    const listed = page.projects.map((project) => {
      const fullName = project.path.replace(/^\/+/, '');
      return {
        project: fullName || project.id,
        id: project.id,
        name: project.name,
        visibility: 'public',
        liveUrl: project.siteUrl,
        projectUrl: `${origin}${project.path}`,
        gitUrl: `${origin}${project.path}.git`,
      };
    });
    return toolOk({
      count: listed.length,
      projects: listed,
      nextCursor: page.next ? encodeExploreCursor(page.next) : null,
    });
  }

  const owned = await listAllAccessibleProjects(readDb, context.userId);
  const filtered = owned.filter(
    (project) =>
      !needle ||
      project.name.toLowerCase().includes(needle) ||
      (project.fullName?.toLowerCase().includes(needle) ?? false),
  );
  const deployments = await latestProductionDeployments(
    readDb,
    filtered.map((project) => project.id),
  );
  const projects = filtered.map((project) => {
    const latest = deployments.get(project.id) ?? null;
    return {
      project: project.fullName ?? project.id,
      id: project.id,
      name: project.name,
      role: project.role,
      visibility: project.visibility,
      liveUrl: project.siteUrl ?? latest?.url ?? null,
      projectUrl: projectPageUrl(origin, project),
      gitUrl: projectGitUrl(origin, project),
      lastDeploy: latest
        ? {
            id: latest.id,
            state: latest.state,
            step: latest.step,
            reason: latest.reason,
            commit: latest.commit.slice(0, 7),
          }
        : null,
    };
  });
  return toolOk({ count: projects.length, projects });
}

async function handleCreateProject(
  args: z.infer<typeof createProjectArgsSchema>,
  context: { request: Request; env: Env; userId: string; ctx?: ExecutionContext },
): Promise<ToolResult> {
  const origin = publicOrigin(context.request);
  const files = args.files ?? [];
  for (const file of files) {
    if (isSecretFilePath(file.path)) {
      return toolError(secretFileRefusal(file.path));
    }
  }
  const createUrl = new URL('/api/command-line/projects/create', origin);
  createUrl.searchParams.set('name', args.name);
  let body: ReadableStream<Uint8Array> | null = null;
  const headers = new Headers({ authorization: bearerHeaderOf(context.request) });
  if (files.length === 0) {
    createUrl.searchParams.set('empty', '1');
  } else {
    createUrl.searchParams.set('waitForStatic', '1');
    headers.set('content-type', 'application/zip');
    const encoder = new TextEncoder();
    body = zipStream(
      files.map((file) => ({
        path: file.path.replace(/^\/+/, ''),
        mode: 0o644,
        read: async () => encoder.encode(file.content),
      })),
      new Date(),
    );
  }
  const createdRes = await commandLineCreateProjectAction({
    request: new Request(createUrl.toString(), { method: 'POST', headers, body }),
    env: context.env,
  });
  if (!createdRes.ok) {
    return toolError(await readErrorMessage(createdRes, 'Could not create the project.', origin));
  }
  const createdSchema = z.looseObject({
    project: z.object({
      id: z.string(),
      name: z.string(),
      fullName: z.nullable(z.string()),
      gitUrl: z.string(),
    }),
    deployState: z.optional(z.string()),
    liveUrl: z.optional(z.nullable(z.string())),
  });
  const createdParsed = createdSchema.safeParse(await createdRes.json().catch(() => null));
  if (!createdParsed.success) {
    return toolError('Project was created but response could not be parsed.');
  }
  const created = createdParsed.data.project;
  let visibility: 'private' | 'public' = 'private';
  let visibilityNote: string | null = null;
  if (args.visibility === 'public') {
    const visRes = await commandLineVisibilityAction({
      request: new Request(`${origin}/api/command-line/projects/visibility`, {
        method: 'POST',
        headers: { authorization: bearerHeaderOf(context.request), 'content-type': 'application/json' },
        body: JSON.stringify({ project: created.id, visibility: 'public' }),
      }),
      env: context.env,
      ctx: context.ctx,
    });
    if (visRes.ok) {
      visibility = 'public';
    } else {
      visibilityNote = await readErrorMessage(visRes, 'Project remained private.');
    }
  }
  const fresh = await findAccessibleProject(context.env.DB, created.id, context.userId);
  const { deployState, liveUrl } = await resolvePostWriteDeploy({
    db: context.env.DB,
    projectId: created.id,
    commitPrefix: null,
    deployable: files.length > 0,
    inlineState: createdParsed.data.deployState,
    inlineLiveUrl: createdParsed.data.liveUrl,
    fallbackSiteUrl: fresh?.siteUrl,
    signal: context.request.signal,
  });
  const projectRef = fresh?.fullName ?? created.fullName ?? created.id;
  return toolOk({
    project: projectRef,
    id: created.id,
    name: created.name,
    visibility,
    visibilityNote,
    projectUrl: projectPageUrl(origin, fresh ?? created),
    liveUrl,
    deployState,
    gitUrl: created.gitUrl,
    shippingStarted: files.length > 0,
    nextStep: liveUrl
      ? `Live now at ${liveUrl}.`
      : files.length > 0
        ? `Call get_deploy_status(project="${projectRef}", waitSeconds=20) to get the live https://<app>.ghostbuild.dev URL.`
        : 'Call push_files to commit files and ship this project live.',
  });
}

async function handleListFiles(
  args: z.infer<typeof listFilesArgsSchema>,
  context: { request: Request; env: Env; userId: string },
): Promise<ToolResult> {
  const resolved = await resolveProjectRef(readOnlyDb(context.env.DB), context.userId, args.project);
  if ('error' in resolved) {
    return toolError(resolved.error);
  }
  const { project } = resolved;
  const runtime = await readerRuntime(context.request, context.env, context.userId, {
    id: project.id,
    connectionId: project.connectionId,
    readsAsPublic: project.role === 'public',
  });
  if ('refusal' in runtime) {
    return toolError(runtime.refusal);
  }
  const target = new URL('/v1/projects/tree', runtime.endpoint);
  target.searchParams.set('project', project.id);
  if (args.ref) {
    target.searchParams.set('ref', args.ref);
  }
  const response = await fetchAccountRuntime(runtime, target, {
    headers: { authorization: `Bearer ${runtime.token}`, origin: publicOrigin(context.request) },
  });
  if (!response.ok) {
    return toolError(await readErrorMessage(response, 'Could not list files for this project.'));
  }
  const treeSchema = z.looseObject({
    ref: z.optional(z.string()),
    commit: z.optional(z.nullable(z.looseObject({ hash: z.string() }))),
    files: z.array(z.looseObject({ path: z.string(), size: z.optional(z.number()) })),
  });
  const parsed = treeSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    return toolError('Could not read file list.');
  }
  const normalizedPrefix = args.prefix?.replace(/^\/+/, '').replace(/\/+$/, '') ?? '';
  const allPaths = parsed.data.files.map((file) => file.path);
  const files = normalizedPrefix
    ? allPaths.filter((path) => path === normalizedPrefix || path.startsWith(`${normalizedPrefix}/`))
    : allPaths;
  return toolOk({
    project: project.fullName ?? project.id,
    ref: parsed.data.ref ?? args.ref ?? project.defaultBranch,
    commit: parsed.data.commit?.hash.slice(0, 7) ?? null,
    count: files.length,
    prefix: normalizedPrefix || undefined,
    files,
  });
}

async function handleReadFile(
  args: z.infer<typeof readFileArgsSchema>,
  context: { request: Request; env: Env; userId: string },
): Promise<ToolResult> {
  if (!args.path && (!args.paths || args.paths.length === 0)) {
    return toolError('Provide path (for one file) or paths (1-10 files).');
  }
  if (args.startLine !== undefined && (!Number.isInteger(args.startLine) || args.startLine < 1)) {
    return toolError('startLine must be a positive integer (1-based).');
  }
  if (args.endLine !== undefined && (!Number.isInteger(args.endLine) || args.endLine < 1)) {
    return toolError('endLine must be a positive integer (1-based).');
  }
  if (args.startLine !== undefined && args.endLine !== undefined && args.endLine < args.startLine) {
    return toolError('endLine must be greater than or equal to startLine.');
  }
  const resolved = await resolveProjectRef(readOnlyDb(context.env.DB), context.userId, args.project);
  if ('error' in resolved) {
    return toolError(resolved.error);
  }
  const { project } = resolved;
  const runtime = await readerRuntime(context.request, context.env, context.userId, {
    id: project.id,
    connectionId: project.connectionId,
    readsAsPublic: project.role === 'public',
  });
  if ('refusal' in runtime) {
    return toolError(runtime.refusal);
  }
  const origin = publicOrigin(context.request);
  const ref = args.ref ?? project.defaultBranch;

  if (args.paths && args.paths.length > 0) {
    const requestedPaths = [...new Set(args.paths)];
    const batchRes = await fetchAccountRuntime(runtime, new URL('/v1/projects/blobs', runtime.endpoint), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runtime.token}`,
        origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        orgProjectId: project.id,
        ref: args.ref,
        paths: requestedPaths,
      }),
    });

    if (batchRes.ok) {
      const batchSchema = z.looseObject({
        commit: z.optional(z.nullable(z.string())),
        ref: z.optional(z.string()),
        files: z.array(runtimeBlobItemSchema),
      });
      const parsedBatch = batchSchema.safeParse(await batchRes.json().catch(() => null));
      if (!parsedBatch.success) {
        return toolError('Could not parse batch file response.');
      }
      return toolOk({
        project: project.fullName ?? project.id,
        ref: parsedBatch.data.ref ?? ref,
        commit: parsedBatch.data.commit?.slice(0, 7) ?? null,
        count: parsedBatch.data.files.length,
        files: parsedBatch.data.files.map((item, idx) =>
          formatBatchBlobEntry(item.path ?? requestedPaths[idx] ?? '', item),
        ),
      });
    }

    if (batchRes.status !== 404) {
      return toolError(await readErrorMessage(batchRes, 'Could not read the requested files.'));
    }

    // Fallback during runtime rollout: fetch each requested blob in parallel.
    const fallbackFiles = await Promise.all(
      requestedPaths.map(async (path) => {
        const target = new URL('/v1/projects/blob', runtime.endpoint);
        target.searchParams.set('project', project.id);
        target.searchParams.set('path', path);
        if (args.ref) {
          target.searchParams.set('ref', args.ref);
        }
        const res = await fetchAccountRuntime(runtime, target, {
          headers: { authorization: `Bearer ${runtime.token}`, origin },
        });
        if (res.status === 404) {
          return { path, missing: true };
        }
        if (!res.ok) {
          return { path, error: await readErrorMessage(res, `Could not read "${path}".`) };
        }
        const parsed = runtimeBlobItemSchema.safeParse(await res.json().catch(() => null));
        if (!parsed.success) {
          return { path, error: `Could not parse "${path}".` };
        }
        return formatBatchBlobEntry(parsed.data.path ?? path, parsed.data);
      }),
    );
    return toolOk({
      project: project.fullName ?? project.id,
      ref,
      count: fallbackFiles.length,
      files: fallbackFiles,
    });
  }

  const singlePath = args.path!;
  const target = new URL('/v1/projects/blob', runtime.endpoint);
  target.searchParams.set('project', project.id);
  target.searchParams.set('path', singlePath);
  if (args.ref) {
    target.searchParams.set('ref', args.ref);
  }
  const response = await fetchAccountRuntime(runtime, target, {
    headers: { authorization: `Bearer ${runtime.token}`, origin },
  });
  if (!response.ok) {
    return toolError(await readErrorMessage(response, `Could not read "${singlePath}".`));
  }
  const parsed = runtimeBlobItemSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    return toolError(`Could not parse "${singlePath}".`);
  }
  if (parsed.data.binary) {
    return toolOk({
      project: project.fullName ?? project.id,
      ref,
      path: singlePath,
      binary: true,
      size: parsed.data.size ?? null,
      note: 'Binary file cannot be displayed as UTF-8 text.',
    });
  }
  const fullContent = parsed.data.content ?? '';
  const lines = fullContent.length === 0 ? [] : fullContent.split('\n');
  const totalLines = lines.length;
  const sliced = args.startLine !== undefined || args.endLine !== undefined;
  const start = args.startLine ?? 1;
  const end = args.endLine !== undefined ? Math.min(args.endLine, totalLines) : totalLines;
  const content = sliced ? (start > totalLines ? '' : lines.slice(start - 1, end).join('\n')) : fullContent;
  return toolOk({
    project: project.fullName ?? project.id,
    ref,
    path: parsed.data.path ?? singlePath,
    size: parsed.data.size ?? fullContent.length,
    totalLines,
    startLine: sliced ? start : undefined,
    endLine: sliced ? Math.max(start - 1, end) : undefined,
    truncated: parsed.data.truncated ?? false,
    content,
  });
}

async function handleSearchFiles(
  args: z.infer<typeof searchFilesArgsSchema>,
  context: { request: Request; env: Env; userId: string },
): Promise<ToolResult> {
  if (args.limit !== undefined && (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 200)) {
    return toolError('limit must be an integer between 1 and 200.');
  }
  const resolved = await resolveProjectRef(readOnlyDb(context.env.DB), context.userId, args.project);
  if ('error' in resolved) {
    return toolError(resolved.error);
  }
  const { project } = resolved;
  const runtime = await readerRuntime(context.request, context.env, context.userId, {
    id: project.id,
    connectionId: project.connectionId,
    readsAsPublic: project.role === 'public',
  });
  if ('refusal' in runtime) {
    return toolError(runtime.refusal);
  }
  const origin = publicOrigin(context.request);
  const target = new URL('/v1/projects/search', runtime.endpoint);
  target.searchParams.set('project', project.id);
  target.searchParams.set('q', args.query);
  if (args.ref) {
    target.searchParams.set('ref', args.ref);
  }
  if (args.prefix) {
    target.searchParams.set('prefix', args.prefix);
  }
  if (args.regex) {
    target.searchParams.set('regex', '1');
  }
  if (args.caseSensitive) {
    target.searchParams.set('caseSensitive', '1');
  }
  if (args.limit !== undefined) {
    target.searchParams.set('limit', String(args.limit));
  }
  const response = await fetchAccountRuntime(runtime, target, {
    headers: { authorization: `Bearer ${runtime.token}`, origin },
  });
  if (response.status === 404) {
    // Graceful fallback during runtime rollout: search file paths via /v1/projects/tree.
    const treeUrl = new URL('/v1/projects/tree', runtime.endpoint);
    treeUrl.searchParams.set('project', project.id);
    if (args.ref) {
      treeUrl.searchParams.set('ref', args.ref);
    }
    const treeRes = await fetchAccountRuntime(runtime, treeUrl, {
      headers: { authorization: `Bearer ${runtime.token}`, origin },
    });
    if (!treeRes.ok) {
      return toolError(await readErrorMessage(treeRes, 'Could not search files for this project.'));
    }
    const treeParsed = z
      .looseObject({ files: z.array(z.looseObject({ path: z.string() })) })
      .safeParse(await treeRes.json().catch(() => null));
    if (!treeParsed.success) {
      return toolError('Could not search files for this project.');
    }
    const needle = args.caseSensitive ? args.query : args.query.toLowerCase();
    const matchedPaths = treeParsed.data.files
      .map((file) => file.path)
      .filter((path) => (args.caseSensitive ? path.includes(needle) : path.toLowerCase().includes(needle)))
      .slice(0, args.limit ?? 50);
    return toolOk({
      project: project.fullName ?? project.id,
      ref: args.ref ?? project.defaultBranch,
      query: args.query,
      note: 'Full-text search is warming up on this runtime; showing matching file paths instead.',
      matchedPaths,
    });
  }
  if (!response.ok) {
    return toolError(await readErrorMessage(response, 'Could not search files for this project.'));
  }
  const searchSchema = z.looseObject({
    commit: z.nullable(z.string()),
    ref: z.string(),
    query: z.string(),
    truncated: z.boolean(),
    scannedFiles: z.number(),
    skippedFiles: z.number(),
    matches: z.array(z.object({ path: z.string(), line: z.number(), text: z.string() })),
  });
  const parsed = searchSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    return toolError('Could not parse search results.');
  }
  return toolOk({
    project: project.fullName ?? project.id,
    ref: parsed.data.ref,
    commit: parsed.data.commit?.slice(0, 7) ?? null,
    query: parsed.data.query,
    count: parsed.data.matches.length,
    truncated: parsed.data.truncated,
    scannedFiles: parsed.data.scannedFiles,
    skippedFiles: parsed.data.skippedFiles,
    matches: parsed.data.matches,
  });
}

async function handleEditFiles(
  args: z.infer<typeof editFilesArgsSchema>,
  context: { request: Request; env: Env; userId: string },
): Promise<ToolResult> {
  for (const edit of args.edits) {
    if (isSecretFilePath(edit.path)) {
      return toolError(secretFileRefusal(edit.path));
    }
  }
  const resolved = await resolveProjectRef(context.env.DB, context.userId, args.project);
  if ('error' in resolved) {
    return toolError(resolved.error);
  }
  const { project } = resolved;
  if (project.role !== 'edit') {
    return toolError('You only have read access to this project. Remix it first with manage_project(action="remix").');
  }
  const runtime = await accountRuntimeFor(context.request, context.env, context.userId, project.connectionId);
  if ('refusal' in runtime) {
    return toolError(runtime.refusal);
  }
  const origin = publicOrigin(context.request);
  const branch = args.branch ?? 'main';
  const uniquePaths = [...new Set(args.edits.map((edit) => edit.path))];
  const message = args.message ?? `Edit ${uniquePaths.slice(0, 3).join(', ')} via GhostBuild MCP`;

  // Fast path: send surgical edits directly to the runtime so blobs are read and patched in one single hop.
  let response = await fetchAccountRuntime(runtime, new URL('/v1/projects/commit', runtime.endpoint), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${runtime.token}`,
      origin,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      orgProjectId: project.id,
      branch,
      message,
      edits: args.edits,
      waitForStaticPublish: true,
    }),
  });

  let fallbackEditedFiles: Array<{ path: string; replacements: number }> | undefined;
  if (response.status === 400) {
    const rawError = await response.text().catch(() => '');
    let errorMessage = rawError.trim().slice(0, 300) || 'Could not commit edited files.';
    try {
      const parsedErr = runtimeErrorSchema.safeParse(JSON.parse(rawError));
      if (parsedErr.success && parsedErr.data.error) {
        errorMessage = parsedErr.data.error;
      }
    } catch {
      // Plain text error body
    }
    // Graceful rollout fallback if an older runtime rejects `edits` on /v1/projects/commit:
    // fetch blobs in parallel and patch before committing.
    if (!errorMessage.includes('at least one file or deletePath')) {
      return toolError(errorMessage);
    }
    const blobSchema = z.looseObject({
      binary: z.optional(z.boolean()),
      truncated: z.optional(z.boolean()),
      content: z.optional(z.nullable(z.string())),
    });
    const fetched = await Promise.all(
      uniquePaths.map(async (path): Promise<{ path: string; error: string } | { path: string; content: string }> => {
        const fetchBlobAt = async (ref: string) => {
          const url = new URL('/v1/projects/blob', runtime.endpoint);
          url.searchParams.set('project', project.id);
          url.searchParams.set('path', path);
          url.searchParams.set('ref', ref);
          return fetchAccountRuntime(runtime, url, {
            headers: { authorization: `Bearer ${runtime.token}`, origin },
          });
        };
        let blobRes = await fetchBlobAt(branch);
        if (blobRes.status === 404 && branch !== 'main') {
          blobRes = await fetchBlobAt('main');
        }
        if (!blobRes.ok) {
          return { path, error: await readErrorMessage(blobRes, `Could not read "${path}" before editing.`) };
        }
        const parsedBlob = blobSchema.safeParse(await blobRes.json().catch(() => null));
        if (!parsedBlob.success) {
          return { path, error: `Could not parse "${path}" before editing.` };
        }
        if (parsedBlob.data.binary) {
          return { path, error: `"${path}" is a binary file and cannot be patched with edit_files.` };
        }
        if (parsedBlob.data.truncated) {
          return { path, error: `"${path}" exceeds the 512 KB patch limit. Use git or push_files instead.` };
        }
        return { path, content: parsedBlob.data.content ?? '' };
      }),
    );
    const fileContents = new Map<string, string>();
    const replacementCounts = new Map<string, number>();
    for (const item of fetched) {
      if ('error' in item) {
        return toolError(item.error);
      }
      fileContents.set(item.path, item.content);
      replacementCounts.set(item.path, 0);
    }
    for (const edit of args.edits) {
      const current = fileContents.get(edit.path) ?? '';
      const applied = applyTextEdit(current, edit);
      if ('error' in applied) {
        return toolError(applied.error);
      }
      fileContents.set(edit.path, applied.content);
      replacementCounts.set(edit.path, (replacementCounts.get(edit.path) ?? 0) + applied.replacements);
    }
    fallbackEditedFiles = uniquePaths.map((path) => ({ path, replacements: replacementCounts.get(path) ?? 0 }));
    const files = uniquePaths.map((path) => ({ path, content: fileContents.get(path) ?? '' }));
    response = await fetchAccountRuntime(runtime, new URL('/v1/projects/commit', runtime.endpoint), {
      method: 'POST',
      headers: {
        authorization: `Bearer ${runtime.token}`,
        origin,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        orgProjectId: project.id,
        branch,
        message,
        files,
        deletePaths: [],
      }),
    });
  }

  if (!response.ok) {
    return toolError(await readErrorMessage(response, 'Could not commit edited files.', origin));
  }
  const commitSchema = z.looseObject({
    commit: z.string(),
    branch: z.string(),
    unchanged: z.boolean(),
    deployable: z.boolean(),
    deployState: z.optional(z.string()),
    liveUrl: z.optional(z.nullable(z.string())),
    editedFiles: z.optional(z.array(z.object({ path: z.string(), replacements: z.number() }))),
  });
  const parsed = commitSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    return toolError('Edit commit completed but response could not be parsed.');
  }
  const shortCommit = parsed.data.commit.slice(0, 7);
  const { deployState, liveUrl } = await resolvePostWriteDeploy({
    db: context.env.DB,
    projectId: project.id,
    commitPrefix: shortCommit.toLowerCase(),
    deployable: parsed.data.deployable,
    inlineState: parsed.data.deployState,
    inlineLiveUrl: parsed.data.liveUrl,
    fallbackSiteUrl: project.siteUrl,
    signal: context.request.signal,
  });
  const projectRef = project.fullName ?? project.id;
  const editedFiles =
    parsed.data.editedFiles ?? fallbackEditedFiles ?? uniquePaths.map((path) => ({ path, replacements: 1 }));
  return toolOk({
    project: projectRef,
    branch: parsed.data.branch,
    commit: shortCommit,
    editedFiles,
    unchanged: parsed.data.unchanged,
    shippingStarted: parsed.data.deployable,
    liveUrl,
    deployState,
    projectUrl: projectPageUrl(origin, project),
    nextStep: liveUrl
      ? `Live now at ${liveUrl}.`
      : parsed.data.deployable
        ? `Build & deploy started. Call get_deploy_status(project="${projectRef}", commit="${shortCommit}", waitSeconds=20) to wait for the live URL.`
        : parsed.data.unchanged
          ? 'No file contents changed compared to the current commit.'
          : 'Saved as code.',
  });
}

async function handlePushFiles(
  args: z.infer<typeof pushFilesArgsSchema>,
  context: { request: Request; env: Env; userId: string },
): Promise<ToolResult> {
  const resolved = await resolveProjectRef(context.env.DB, context.userId, args.project);
  if ('error' in resolved) {
    return toolError(resolved.error);
  }
  const { project } = resolved;
  if (project.role !== 'edit') {
    return toolError('You only have read access to this project. Remix it first with manage_project(action="remix").');
  }
  const runtime = await accountRuntimeFor(context.request, context.env, context.userId, project.connectionId);
  if ('refusal' in runtime) {
    return toolError(runtime.refusal);
  }
  const origin = publicOrigin(context.request);
  const response = await fetchAccountRuntime(runtime, new URL('/v1/projects/commit', runtime.endpoint), {
    method: 'POST',
    headers: {
      authorization: `Bearer ${runtime.token}`,
      origin,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      orgProjectId: project.id,
      branch: args.branch ?? 'main',
      message: args.message ?? 'Update project via GhostBuild MCP',
      files: args.files ?? [],
      deletePaths: args.deletePaths ?? [],
      waitForStaticPublish: true,
    }),
  });
  if (!response.ok) {
    return toolError(await readErrorMessage(response, 'Could not commit files to this project.', origin));
  }
  const commitSchema = z.looseObject({
    commit: z.string(),
    branch: z.string(),
    unchanged: z.boolean(),
    deployable: z.boolean(),
    deployState: z.optional(z.string()),
    liveUrl: z.optional(z.nullable(z.string())),
  });
  const parsed = commitSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    return toolError('Commit completed but response could not be parsed.');
  }
  const shortCommit = parsed.data.commit.slice(0, 7);
  const { deployState, liveUrl } = await resolvePostWriteDeploy({
    db: context.env.DB,
    projectId: project.id,
    commitPrefix: shortCommit.toLowerCase(),
    deployable: parsed.data.deployable,
    inlineState: parsed.data.deployState,
    inlineLiveUrl: parsed.data.liveUrl,
    fallbackSiteUrl: project.siteUrl,
    signal: context.request.signal,
  });
  const projectRef = project.fullName ?? project.id;
  return toolOk({
    project: projectRef,
    branch: parsed.data.branch,
    commit: shortCommit,
    unchanged: parsed.data.unchanged,
    shippingStarted: parsed.data.deployable,
    liveUrl,
    deployState,
    projectUrl: projectPageUrl(origin, project),
    nextStep: liveUrl
      ? `Live now at ${liveUrl}.`
      : parsed.data.deployable
        ? `Build & deploy started. Call get_deploy_status(project="${projectRef}", commit="${shortCommit}", waitSeconds=20) to wait for the live URL.`
        : parsed.data.unchanged
          ? 'No files changed compared to the current commit.'
          : 'Saved as code (add index.html, a web app build script, or ghostbuild.json to ship live).',
  });
}

async function handleGetDeployStatus(
  args: z.infer<typeof deployStatusArgsSchema>,
  context: { request: Request; env: Env; userId: string },
): Promise<ToolResult> {
  if (
    args.waitSeconds !== undefined &&
    (!Number.isInteger(args.waitSeconds) || args.waitSeconds < 0 || args.waitSeconds > MAX_DEPLOY_WAIT_SECONDS)
  ) {
    return toolError(`waitSeconds must be an integer between 0 and ${MAX_DEPLOY_WAIT_SECONDS}.`);
  }
  const resolved = await resolveProjectRef(readOnlyDb(context.env.DB), context.userId, args.project);
  if ('error' in resolved) {
    return toolError(resolved.error);
  }
  const { project } = resolved;
  const origin = publicOrigin(context.request);
  const commitPrefix = args.commit?.toLowerCase();
  const deadline = args.waitSeconds ? Date.now() + args.waitSeconds * 1_000 : 0;
  // Fresh commit/wait polling reads primary D1 so status immediately reflects newly written deployment rows.
  const statusDb: D1ReadClient = commitPrefix || deadline > 0 ? context.env.DB : readOnlyDb(context.env.DB);

  let runs = await latestDeployments(statusDb, project.id, KEPT_DEPLOYMENTS);
  const pickTarget = async (list: typeof runs) => {
    if (args.deploymentId) {
      return (
        list.find((run) => run.id === args.deploymentId) ??
        (await findProjectDeployment(statusDb, project.id, args.deploymentId))
      );
    }
    if (commitPrefix) {
      return list.find((run) => run.commit.toLowerCase().startsWith(commitPrefix)) ?? null;
    }
    return list[0] ?? null;
  };

  let logTarget = await pickTarget(runs);
  while (deadline > Date.now() && !context.request.signal.aborted) {
    const waitingForCommit = Boolean(commitPrefix && !logTarget);
    const waitingForCompletion = Boolean(logTarget && IN_PROGRESS_DEPLOY_STATES.has(logTarget.state));
    if (!waitingForCommit && !waitingForCompletion) {
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      break;
    }
    await abortableSleep(Math.min(DEPLOY_WAIT_POLL_MS, remaining), context.request.signal);
    runs = await latestDeployments(context.env.DB, project.id, KEPT_DEPLOYMENTS);
    logTarget = await pickTarget(runs);
  }

  if (args.deploymentId && !logTarget) {
    return toolError(`Deployment "${args.deploymentId}" was not found for this project.`);
  }

  let buildLog: string | null = null;
  let buildLogTruncated = false;
  const shouldFetchLog =
    Boolean(logTarget) &&
    project.role !== 'public' &&
    (args.includeLog === true || (args.includeLog !== false && logTarget?.state === 'failed'));
  if (shouldFetchLog && logTarget) {
    const runtime = await accountRuntimeFor(context.request, context.env, context.userId, project.connectionId);
    if (!('refusal' in runtime)) {
      const target = new URL('/v1/projects/deploy-log', runtime.endpoint);
      target.search = new URLSearchParams({ project: project.id, deployment: logTarget.id }).toString();
      const logRes = await fetchAccountRuntime(runtime, target, {
        headers: { authorization: `Bearer ${runtime.token}`, origin },
      });
      if (logRes.ok) {
        const rawLog = await logRes.text();
        if (args.includeLog !== true && rawLog.length > AUTO_FAILURE_LOG_MAX_CHARS) {
          buildLog = rawLog.slice(-AUTO_FAILURE_LOG_MAX_CHARS);
          buildLogTruncated = true;
        } else {
          buildLog = rawLog;
        }
      }
    }
  }
  const freshProject = deadline > 0 ? await findAccessibleProject(context.env.DB, project.id, context.userId) : project;
  const deployments = runs.map((run) => ({
    id: run.id,
    kind: run.kind,
    branch: run.branch,
    commit: run.commit.slice(0, 7),
    state: run.state,
    step: run.step,
    failureStage: run.failureStage,
    url: run.url,
    reason: run.reason,
    createdAt: new Date(run.createdAt).toISOString(),
    updatedAt: new Date(run.updatedAt).toISOString(),
  }));
  const stillRunning = Boolean(
    (commitPrefix && !logTarget) || (logTarget && IN_PROGRESS_DEPLOY_STATES.has(logTarget.state)),
  );
  return toolOk({
    project: project.fullName ?? project.id,
    projectUrl: projectPageUrl(origin, project),
    liveUrl: freshProject?.siteUrl ?? project.siteUrl,
    stillRunning: stillRunning ? true : undefined,
    deployments,
    buildLog: buildLog ?? undefined,
    buildLogTruncated: buildLog !== null && buildLogTruncated ? true : undefined,
  });
}

async function handleGetRuntimeLogs(
  args: z.infer<typeof runtimeLogsArgsSchema>,
  context: { request: Request; env: Env; userId: string },
): Promise<ToolResult> {
  const resolved = await resolveProjectRef(readOnlyDb(context.env.DB), context.userId, args.project);
  if ('error' in resolved) {
    return toolError(resolved.error);
  }
  const origin = publicOrigin(context.request);
  const logsUrl = new URL('/api/command-line/logs', origin);
  logsUrl.searchParams.set('project', resolved.project.id);
  if (args.since) {
    logsUrl.searchParams.set('since', args.since);
  }
  if (args.errorsOnly) {
    logsUrl.searchParams.set('level', 'error');
  }
  if (args.limit !== undefined) {
    if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > MAX_WORKER_LOG_LIMIT) {
      return toolError(`Limit must be an integer between 1 and ${MAX_WORKER_LOG_LIMIT}.`);
    }
    logsUrl.searchParams.set('limit', String(args.limit));
  }
  const res = await commandLineLogsAction({
    request: new Request(logsUrl.toString(), {
      headers: { authorization: bearerHeaderOf(context.request) },
    }),
    env: context.env,
  });
  if (!res.ok) {
    return toolError(await readErrorMessage(res, 'Could not fetch runtime logs.'));
  }
  return toolOkText(await res.text());
}

const FULL_COMMIT_PATTERN = /^[0-9a-f]{40}$/;

async function resolveCommitHash(
  runtime: AccountRuntimeTarget,
  origin: string,
  projectId: string,
  rawCommit: string,
  ref = 'main',
): Promise<{ commit: string } | { error: string }> {
  const normalized = rawCommit.trim().toLowerCase();
  if (FULL_COMMIT_PATTERN.test(normalized)) {
    return { commit: normalized };
  }
  const url = new URL('/v1/projects/commits', runtime.endpoint);
  url.searchParams.set('project', projectId);
  url.searchParams.set('ref', ref);
  url.searchParams.set('limit', '100');
  const res = await fetchAccountRuntime(runtime, url, {
    headers: { authorization: `Bearer ${runtime.token}`, origin },
  });
  if (!res.ok) {
    return { error: await readErrorMessage(res, `Could not look up commit "${rawCommit}".`) };
  }
  const parsed = z
    .object({ commits: z.array(z.looseObject({ hash: z.string() })) })
    .safeParse(await res.json().catch(() => null));
  if (!parsed.success) {
    return { error: `Could not resolve commit "${rawCommit}".` };
  }
  const matches = parsed.data.commits.filter((item) => item.hash.toLowerCase().startsWith(normalized));
  if (matches.length === 1) {
    return { commit: matches[0]!.hash };
  }
  if (matches.length > 1) {
    return { error: `Commit prefix "${rawCommit}" is ambiguous. Provide more characters of the commit hash.` };
  }
  return { error: `Commit "${rawCommit}" was not found in recent history. Pass the full 40-character commit hash.` };
}

async function handleInspectProject(
  args: z.infer<typeof inspectProjectArgsSchema>,
  context: { request: Request; env: Env; userId: string },
): Promise<ToolResult> {
  const readDb = readOnlyDb(context.env.DB);
  const resolved = await resolveProjectRef(readDb, context.userId, args.project);
  if ('error' in resolved) {
    return toolError(resolved.error);
  }
  const { project } = resolved;
  const origin = publicOrigin(context.request);
  const auth = bearerHeaderOf(context.request);

  switch (args.what) {
    case 'overview': {
      const [runtime, recentRuns] = await Promise.all([
        readerRuntime(context.request, context.env, context.userId, {
          id: project.id,
          connectionId: project.connectionId,
          readsAsPublic: project.role === 'public',
        }),
        latestDeployments(readDb, project.id, 3),
      ]);
      if ('refusal' in runtime) {
        return toolError(runtime.refusal);
      }
      const target = new URL('/v1/projects/overview', runtime.endpoint);
      target.searchParams.set('project', project.id);
      if (args.ref) {
        target.searchParams.set('ref', args.ref);
      }
      const res = await fetchAccountRuntime(runtime, target, {
        headers: { authorization: `Bearer ${runtime.token}`, origin },
      });
      const latest = recentRuns[0] ?? null;
      const latestDeploy = latest
        ? {
            id: latest.id,
            branch: latest.branch,
            commit: latest.commit.slice(0, 7),
            state: latest.state,
            step: latest.step,
            url: latest.url,
            reason: latest.reason,
          }
        : null;
      if (res.ok) {
        const overviewSchema = z.looseObject({
          commit: z.nullable(z.string()),
          ref: z.string(),
          totalFiles: z.number(),
          files: z.array(z.string()),
          truncated: z.boolean(),
          keyFiles: z.record(z.string(), z.object({ content: z.string(), truncated: z.boolean() })),
        });
        const parsed = overviewSchema.safeParse(await res.json().catch(() => null));
        if (!parsed.success) {
          return toolError('Could not parse project overview.');
        }
        return toolOk({
          project: project.fullName ?? project.id,
          id: project.id,
          name: project.name,
          role: project.role,
          visibility: project.visibility,
          defaultBranch: project.defaultBranch,
          liveUrl: project.siteUrl ?? latest?.url ?? null,
          projectUrl: projectPageUrl(origin, project),
          gitUrl: projectGitUrl(origin, project),
          ref: parsed.data.ref,
          commit: parsed.data.commit?.slice(0, 7) ?? null,
          latestDeploy,
          totalFiles: parsed.data.totalFiles,
          files: parsed.data.files,
          filesTruncated: parsed.data.truncated || undefined,
          keyFiles: parsed.data.keyFiles,
        });
      }
      if (res.status !== 404) {
        return toolError(await readErrorMessage(res, 'Could not load project overview.'));
      }
      // Graceful rollout fallback: fetch file tree while older runtime upgrades.
      const treeUrl = new URL('/v1/projects/tree', runtime.endpoint);
      treeUrl.searchParams.set('project', project.id);
      if (args.ref) {
        treeUrl.searchParams.set('ref', args.ref);
      }
      const treeRes = await fetchAccountRuntime(runtime, treeUrl, {
        headers: { authorization: `Bearer ${runtime.token}`, origin },
      });
      if (!treeRes.ok) {
        return toolError(await readErrorMessage(treeRes, 'Could not load project overview.'));
      }
      const treeParsed = z
        .looseObject({
          commit: z.optional(z.nullable(z.looseObject({ hash: z.string() }))),
          files: z.array(z.looseObject({ path: z.string() })),
        })
        .safeParse(await treeRes.json().catch(() => null));
      if (!treeParsed.success) {
        return toolError('Could not parse project overview.');
      }
      const paths = treeParsed.data.files.map((file) => file.path).sort();
      return toolOk({
        project: project.fullName ?? project.id,
        id: project.id,
        name: project.name,
        role: project.role,
        visibility: project.visibility,
        defaultBranch: project.defaultBranch,
        liveUrl: project.siteUrl ?? latest?.url ?? null,
        projectUrl: projectPageUrl(origin, project),
        gitUrl: projectGitUrl(origin, project),
        ref: args.ref ?? project.defaultBranch,
        commit: treeParsed.data.commit?.hash.slice(0, 7) ?? null,
        latestDeploy,
        totalFiles: paths.length,
        files: paths.slice(0, 80),
        filesTruncated: paths.length > 80 || undefined,
        keyFiles: {},
      });
    }
    case 'commits': {
      const limit = args.limit ?? 20;
      if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
        return toolError('limit must be an integer between 1 and 100.');
      }
      const runtime = await readerRuntime(context.request, context.env, context.userId, {
        id: project.id,
        connectionId: project.connectionId,
        readsAsPublic: project.role === 'public',
      });
      if ('refusal' in runtime) {
        return toolError(runtime.refusal);
      }
      const target = new URL('/v1/projects/commits', runtime.endpoint);
      target.searchParams.set('project', project.id);
      if (args.ref) {
        target.searchParams.set('ref', args.ref);
      }
      target.searchParams.set('limit', String(limit));
      const res = await fetchAccountRuntime(runtime, target, {
        headers: { authorization: `Bearer ${runtime.token}`, origin },
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not load project history.'));
      }
      const parsed = z
        .object({
          commits: z.array(
            z.object({
              hash: z.string(),
              message: z.string(),
              author: z.object({ name: z.string(), email: z.string() }),
              committedAt: z.number(),
            }),
          ),
        })
        .safeParse(await res.json().catch(() => null));
      if (!parsed.success) {
        return toolError('Could not parse project history.');
      }
      return toolOk({
        project: project.fullName ?? project.id,
        ref: args.ref ?? project.defaultBranch,
        commits: parsed.data.commits.map((item) => ({
          commit: item.hash.slice(0, 7),
          hash: item.hash,
          message: item.message,
          author: item.author.name,
          committedAt: new Date(item.committedAt * 1_000).toISOString(),
        })),
      });
    }
    case 'commit_diff': {
      if (!args.commit) {
        return toolError('Provide commit (7-40 hex chars) for what="commit_diff".');
      }
      const runtime = await readerRuntime(context.request, context.env, context.userId, {
        id: project.id,
        connectionId: project.connectionId,
        readsAsPublic: project.role === 'public',
      });
      if ('refusal' in runtime) {
        return toolError(runtime.refusal);
      }
      const resolvedCommit = await resolveCommitHash(runtime, origin, project.id, args.commit, args.ref ?? 'main');
      if ('error' in resolvedCommit) {
        return toolError(resolvedCommit.error);
      }
      const target = new URL('/v1/projects/commit-diff', runtime.endpoint);
      target.searchParams.set('project', project.id);
      target.searchParams.set('commit', resolvedCommit.commit);
      const res = await fetchAccountRuntime(runtime, target, {
        headers: { authorization: `Bearer ${runtime.token}`, origin },
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not read commit diff.'));
      }
      return toolOkText(await res.text());
    }
    case 'branches': {
      const res = await commandLineBranchesAction({
        request: new Request(`${origin}/api/command-line/branches?project=${encodeURIComponent(project.id)}`, {
          headers: { authorization: auth },
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not list branches.'));
      }
      return toolOkText(await res.text());
    }
    case 'domains': {
      const res = await commandLineDomainsListAction({
        request: new Request(`${origin}/api/command-line/domains?project=${encodeURIComponent(project.id)}`, {
          headers: { authorization: auth },
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not list custom domains.'));
      }
      return toolOkText(await res.text());
    }
    case 'secrets': {
      const res = await commandLineSecretsListAction({
        request: new Request(`${origin}/api/command-line/secrets?project=${encodeURIComponent(project.id)}`, {
          headers: { authorization: auth },
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not list runtime secrets.'));
      }
      return toolOkText(await res.text());
    }
    case 'health': {
      const res = await readProjectHealth({
        request: context.request,
        env: context.env,
        userId: context.userId,
        projectId: project.id,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not load app health.'));
      }
      return toolOkText(await res.text());
    }
    case 'threads': {
      const target = new URL('/api/command-line/threads', origin);
      target.searchParams.set('project', project.id);
      if (args.threadNumber !== undefined) {
        if (!Number.isInteger(args.threadNumber) || args.threadNumber < 1) {
          return toolError('threadNumber must be a positive integer.');
        }
        target.searchParams.set('number', String(args.threadNumber));
      } else if (args.limit !== undefined) {
        if (!Number.isInteger(args.limit) || args.limit < 1 || args.limit > 50) {
          return toolError('limit must be an integer between 1 and 50.');
        }
        target.searchParams.set('limit', String(args.limit));
      }
      const res = await commandLineThreadsAction({
        request: new Request(target.toString(), { headers: { authorization: auth } }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not load comment threads.'));
      }
      return toolOkText(await res.text());
    }
    case 'shares': {
      const res = await commandLineSharesAction({
        request: new Request(`${origin}/api/command-line/shares?project=${encodeURIComponent(project.id)}`, {
          headers: { authorization: auth },
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not load project sharing.'));
      }
      return toolOkText(await res.text());
    }
  }
}

async function handleManageProject(
  args: z.infer<typeof manageProjectArgsSchema>,
  context: { request: Request; env: Env; userId: string; ctx?: ExecutionContext },
): Promise<ToolResult> {
  const resolved = await resolveProjectRef(context.env.DB, context.userId, args.project);
  if ('error' in resolved) {
    return toolError(resolved.error);
  }
  const { project } = resolved;
  const origin = publicOrigin(context.request);
  const auth = bearerHeaderOf(context.request);

  switch (args.action) {
    case 'remix': {
      const copyBody = args.name ? { project: project.id, name: args.name } : { project: project.id };
      const res = await commandLineCopyProjectAction({
        request: new Request(`${origin}/api/command-line/projects/copy`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify(copyBody),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not remix this project.'));
      }
      const copiedSchema = z.object({
        project: z.object({
          id: z.string(),
          fullName: z.nullable(z.string()),
          gitUrl: z.string(),
        }),
      });
      const parsed = copiedSchema.safeParse(await res.json().catch(() => null));
      if (!parsed.success) {
        return toolError('Project was remixed but response could not be parsed.');
      }
      const copy = parsed.data.project;
      return toolOk({
        remixedFrom: project.fullName ?? project.id,
        project: copy.fullName ?? copy.id,
        id: copy.id,
        projectUrl: projectPageUrl(origin, copy),
        gitUrl: copy.gitUrl,
      });
    }
    case 'set_visibility': {
      if (!args.visibility) {
        return toolError('Provide visibility ("public" or "private").');
      }
      const res = await commandLineVisibilityAction({
        request: new Request(`${origin}/api/command-line/projects/visibility`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ project: project.id, visibility: args.visibility }),
        }),
        env: context.env,
        ctx: context.ctx,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not update visibility.'));
      }
      return toolOk({ project: project.fullName ?? project.id, visibility: args.visibility });
    }
    case 'list_secrets': {
      const res = await commandLineSecretsListAction({
        request: new Request(`${origin}/api/command-line/secrets?project=${encodeURIComponent(project.id)}`, {
          headers: { authorization: auth },
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not list runtime secrets.'));
      }
      return toolOkText(await res.text());
    }
    case 'set_secret': {
      if (!args.secretName || args.secretValue === undefined) {
        return toolError('Provide both secretName and secretValue.');
      }
      const res = await commandLineSecretsSetAction({
        request: new Request(`${origin}/api/command-line/secrets/set`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ project: project.id, name: args.secretName, value: args.secretValue }),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not save secret.'));
      }
      return toolOk({ project: project.fullName ?? project.id, savedSecret: args.secretName });
    }
    case 'delete_secret': {
      if (!args.secretName) {
        return toolError('Provide secretName to delete.');
      }
      const res = await commandLineSecretsDeleteAction({
        request: new Request(`${origin}/api/command-line/secrets/delete`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ project: project.id, name: args.secretName }),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not delete secret.'));
      }
      return toolOk({ project: project.fullName ?? project.id, deletedSecret: args.secretName });
    }
    case 'rename': {
      if (!args.name) {
        return toolError('Provide name for action="rename".');
      }
      const res = await commandLineRenameAction({
        request: new Request(`${origin}/api/command-line/projects/rename`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ project: project.id, name: args.name }),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not rename project.'));
      }
      return toolOkText(await res.text());
    }
    case 'add_domain': {
      if (!args.hostname) {
        return toolError('Provide hostname for action="add_domain".');
      }
      const res = await commandLineDomainsAddAction({
        request: new Request(`${origin}/api/command-line/domains/add`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ project: project.id, hostname: args.hostname }),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not add custom domain.'));
      }
      return toolOkText(await res.text());
    }
    case 'delete_domain': {
      if (!args.hostname) {
        return toolError('Provide hostname for action="delete_domain".');
      }
      const res = await commandLineDomainsDeleteAction({
        request: new Request(`${origin}/api/command-line/domains/delete`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ project: project.id, hostname: args.hostname }),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not remove custom domain.'));
      }
      return toolOkText(await res.text());
    }
    case 'restore_version': {
      if (!args.commit) {
        return toolError('Provide commit (7-40 hex chars) for action="restore_version".');
      }
      if (project.role !== 'edit') {
        return toolError('You only have read access to this project.');
      }
      const runtime = await accountRuntimeFor(context.request, context.env, context.userId, project.connectionId);
      if ('refusal' in runtime) {
        return toolError(runtime.refusal);
      }
      const resolvedCommit = await resolveCommitHash(runtime, origin, project.id, args.commit);
      if ('error' in resolvedCommit) {
        return toolError(resolvedCommit.error);
      }
      const res = await fetchAccountRuntime(runtime, new URL('/v1/projects/restore', runtime.endpoint), {
        method: 'POST',
        headers: {
          authorization: `Bearer ${runtime.token}`,
          origin,
          'content-type': 'application/json',
        },
        body: JSON.stringify({ orgProjectId: project.id, commit: resolvedCommit.commit }),
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not restore that version.'));
      }
      const restored = z
        .object({ oldCommit: z.string(), newCommit: z.string(), sourceCommit: z.string() })
        .safeParse(await res.json().catch(() => null));
      if (!restored.success) {
        return toolError('Version was restored but response could not be parsed.');
      }
      const shortNew = restored.data.newCommit.slice(0, 7);
      return toolOk({
        project: project.fullName ?? project.id,
        restoredFrom: restored.data.sourceCommit.slice(0, 7),
        commit: shortNew,
        previousCommit: restored.data.oldCommit.slice(0, 7),
        nextStep: `Restore commit pushed to main. Call get_deploy_status(project="${project.fullName ?? project.id}", commit="${shortNew}", waitSeconds=20) to verify it is live.`,
      });
    }
    case 'rerun_deploy': {
      let deploymentId = args.deploymentId;
      if (!deploymentId) {
        const runs = await latestDeployments(context.env.DB, project.id, KEPT_DEPLOYMENTS);
        deploymentId = runs.find((run) => run.state === 'failed')?.id;
        if (!deploymentId) {
          return toolError('No recent failed deployment found to rerun.');
        }
      }
      const res = await commandLineRerunAction({
        request: new Request(`${origin}/api/command-line/runs/rerun`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ project: project.id, deployment: deploymentId }),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not rerun deployment.'));
      }
      return toolOkText(await res.text());
    }
    case 'delete_branch': {
      if (!args.branch) {
        return toolError('Provide branch to delete.');
      }
      const res = await commandLineBranchDeleteAction({
        request: new Request(`${origin}/api/command-line/branches/delete`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ project: project.id, branch: args.branch }),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not delete branch.'));
      }
      return toolOkText(await res.text());
    }
    case 'create_thread': {
      if (!args.body) {
        return toolError('Provide body for action="create_thread".');
      }
      const res = await commandLineThreadCreateAction({
        request: new Request(`${origin}/api/command-line/threads/create`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ project: project.id, body: args.body }),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not create comment thread.'));
      }
      return toolOkText(await res.text());
    }
    case 'reply_thread': {
      if (!args.threadNumber || !Number.isInteger(args.threadNumber) || args.threadNumber < 1 || !args.body) {
        return toolError('Provide threadNumber and body for action="reply_thread".');
      }
      const res = await commandLineThreadReplyAction({
        request: new Request(`${origin}/api/command-line/threads/reply`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ project: project.id, number: args.threadNumber, body: args.body }),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not reply to comment thread.'));
      }
      return toolOkText(await res.text());
    }
    case 'close_thread':
    case 'reopen_thread': {
      if (!args.threadNumber || !Number.isInteger(args.threadNumber) || args.threadNumber < 1) {
        return toolError(`Provide threadNumber for action="${args.action}".`);
      }
      const res = await commandLineThreadStateAction({
        request: new Request(`${origin}/api/command-line/threads/state`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({
            project: project.id,
            number: args.threadNumber,
            action: args.action === 'close_thread' ? 'close' : 'reopen',
            reason: args.action === 'close_thread' ? args.closeReason : undefined,
          }),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not update comment thread.'));
      }
      return toolOkText(await res.text());
    }
    case 'add_share': {
      if (!args.shareTarget) {
        return toolError('Provide shareTarget (username or email) for action="add_share".');
      }
      const res = await commandLineSharesAddAction({
        request: new Request(`${origin}/api/command-line/shares/add`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({
            project: project.id,
            to: args.shareTarget,
            role: args.shareRole ?? 'edit',
          }),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not share project.'));
      }
      return toolOkText(await res.text());
    }
    case 'remove_share': {
      if (!args.shareTarget) {
        return toolError('Provide shareTarget (username or email) for action="remove_share".');
      }
      const res = await commandLineSharesRemoveAction({
        request: new Request(`${origin}/api/command-line/shares/remove`, {
          method: 'POST',
          headers: { authorization: auth, 'content-type': 'application/json' },
          body: JSON.stringify({ project: project.id, target: args.shareTarget }),
        }),
        env: context.env,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not remove collaborator access.'));
      }
      return toolOkText(await res.text());
    }
    case 'delete_project': {
      const res = await deleteManagedProject({
        request: context.request,
        env: context.env,
        userId: context.userId,
        projectId: project.id,
      });
      if (!res.ok) {
        return toolError(await readErrorMessage(res, 'Could not delete project.'));
      }
      return toolOk({ deleted: project.fullName ?? project.id, id: project.id });
    }
  }
}

type RawToolArguments = z.infer<typeof toolCallParamsSchema>['arguments'];

async function dispatchToolCall(
  name: string,
  rawArgs: RawToolArguments,
  context: { request: Request; env: Env; userId: string; ctx?: ExecutionContext },
): Promise<ToolResult> {
  const input = rawArgs ?? {};
  switch (name) {
    case 'list_projects': {
      const parsed = listProjectsArgsSchema.safeParse(input);
      return parsed.success ? handleListProjects(parsed.data, context) : toolError('Invalid list_projects arguments.');
    }
    case 'create_project': {
      const parsed = createProjectArgsSchema.safeParse(input);
      return parsed.success ? handleCreateProject(parsed.data, context) : toolError('Provide a project name.');
    }
    case 'list_files': {
      const parsed = listFilesArgsSchema.safeParse(input);
      return parsed.success ? handleListFiles(parsed.data, context) : toolError('Provide project.');
    }
    case 'read_file': {
      const parsed = readFileArgsSchema.safeParse(input);
      return parsed.success ? handleReadFile(parsed.data, context) : toolError('Provide project and path.');
    }
    case 'search_files': {
      const parsed = searchFilesArgsSchema.safeParse(input);
      return parsed.success ? handleSearchFiles(parsed.data, context) : toolError('Provide project and query.');
    }
    case 'edit_files': {
      const parsed = editFilesArgsSchema.safeParse(input);
      return parsed.success ? handleEditFiles(parsed.data, context) : toolError('Provide project and edits.');
    }
    case 'push_files': {
      const parsed = pushFilesArgsSchema.safeParse(input);
      return parsed.success
        ? handlePushFiles(parsed.data, context)
        : toolError('Provide project and files or deletePaths.');
    }
    case 'get_deploy_status': {
      const parsed = deployStatusArgsSchema.safeParse(input);
      return parsed.success ? handleGetDeployStatus(parsed.data, context) : toolError('Provide project.');
    }
    case 'get_runtime_logs': {
      const parsed = runtimeLogsArgsSchema.safeParse(input);
      return parsed.success ? handleGetRuntimeLogs(parsed.data, context) : toolError('Provide project.');
    }
    case 'inspect_project': {
      const parsed = inspectProjectArgsSchema.safeParse(input);
      return parsed.success ? handleInspectProject(parsed.data, context) : toolError('Provide project and what.');
    }
    case 'manage_project': {
      const parsed = manageProjectArgsSchema.safeParse(input);
      return parsed.success ? handleManageProject(parsed.data, context) : toolError('Provide action and project.');
    }
    default:
      return toolError(`Unknown tool "${name}".`);
  }
}

function negotiatedProtocolVersion(requested?: string): string {
  if (requested && SUPPORTED_PROTOCOL_VERSIONS.some((version) => version === requested)) {
    return requested;
  }
  return DEFAULT_PROTOCOL_VERSION;
}

async function handleJsonRpcMessage(
  msg: z.infer<typeof jsonRpcMessageSchema>,
  context: { request: Request; env: Env; userId: string; ctx?: ExecutionContext },
): Promise<JsonRpcReply | null> {
  // JSON-RPC notifications (no `id`, or `id: null` on a `notifications/*` message) receive no response payload.
  if (msg.id === undefined || (msg.id === null && msg.method.startsWith('notifications/'))) {
    return null;
  }
  const id = msg.id;
  switch (msg.method) {
    case 'initialize': {
      const parsed = initializeParamsSchema.safeParse(msg.params ?? {});
      const protocolVersion = negotiatedProtocolVersion(parsed.success ? parsed.data.protocolVersion : undefined);
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: SERVER_INFO,
          instructions: SERVER_INSTRUCTIONS,
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: MCP_TOOLS } };
    case 'resources/list':
      return { jsonrpc: '2.0', id, result: { resources: [] } };
    case 'prompts/list':
      return { jsonrpc: '2.0', id, result: { prompts: [] } };
    case 'tools/call': {
      const parsed = toolCallParamsSchema.safeParse(msg.params ?? null);
      if (!parsed.success) {
        return { jsonrpc: '2.0', id, error: { code: -32602, message: 'Provide tool name and arguments.' } };
      }
      const result = await dispatchToolCall(parsed.data.name, parsed.data.arguments ?? {}, context);
      return { jsonrpc: '2.0', id, result };
    }
    default:
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${msg.method}` } };
  }
}

function mcpUnauthorized(request: Request): Response {
  const origin = publicOrigin(request);
  return Response.json(
    {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32001, message: 'Authentication required. Complete OAuth sign-in or provide a Bearer token.' },
    },
    {
      status: 401,
      headers: {
        ...NO_STORE,
        ...mcpCorsHeaders(),
        'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource", scope="${MCP_SCOPE}"`,
      },
    },
  );
}

/**
 * `GET /.well-known/mcp/server-card.json` and `GET /.well-known/mcp.json`: self-contained machine-readable agent
 * discovery card so any visiting agent (Antigravity, Gemini, Claude in Chrome, Codex, or CLI agents) immediately
 * learns how to connect via OAuth 2.1 Streamable HTTP MCP or the local CLI.
 */
export function mcpServerCardAction({ request }: { request: Request }): Response {
  const origin = publicOrigin(request);
  return Response.json(
    {
      name: SERVER_INFO.name,
      title: SERVER_INFO.title,
      version: SERVER_INFO.version,
      description:
        'Personal software hosting: inspect, edit, and ship live web apps from Gemini, Claude, Antigravity, ChatGPT/Codex, Chrome extensions, or git.',
      endpoint: `${origin}/mcp`,
      transport: 'streamable-http',
      protocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS],
      authentication: {
        type: 'oauth2.1',
        pkce: 'S256',
        dynamicClientRegistration: true,
        rotatingRefreshTokens: true,
        bearerTokenSupported: true,
        protectedResourceMetadata: `${origin}/.well-known/oauth-protected-resource`,
        authorizationServerMetadata: `${origin}/.well-known/oauth-authorization-server`,
      },
      documentation: `${origin}/llms.txt`,
      skill: `${origin}/cli/SKILL.md`,
      cliInstall: `curl -fsSL ${origin}/install.sh | bash`,
      setup: {
        gemini: `Open https://gemini.google.com/customize/connectors?mcp_url=${encodeURIComponent(`${origin}/mcp`)} (or Create custom app -> ${origin}/mcp; syncs automatically to Gemini Android/iOS).`,
        claude: `Open https://claude.ai/directory/ghostbuild (syncs to Claude web, Mac, iOS, and Android), or run: claude mcp add --transport http ghostbuild ${origin}/mcp`,
        antigravity: `Add {"mcpServers":{"ghostbuild":{"url":"${origin}/mcp"}}} to ~/.gemini/config/mcp_config.json (shared by Antigravity desktop and agy CLI).`,
        chatgptCodex: `Open https://chatgpt.com/#settings/Connectors -> Developer Mode -> Create app -> ${origin}/mcp (syncs to ChatGPT Mac/iOS/Android), or run: codex mcp add ghostbuild --url ${origin}/mcp`,
        chromeExtensions: `Connect to ${origin}/mcp (Streamable HTTP, CORS enabled, chrome-extension:// OAuth callbacks supported).`,
      },
      tools: MCP_TOOLS.map((tool) => ({
        name: tool.name,
        title: tool.annotations.title,
        description: tool.description,
        readOnly: Boolean(tool.annotations.readOnlyHint),
      })),
    },
    {
      headers: {
        'cache-control': 'public, max-age=300',
        ...mcpCorsHeaders(),
      },
    },
  );
}

/**
 * `/mcp`: Stateless Streamable HTTP MCP server (MCP 2025-03-26 / 2025-06-18 / 2025-11-25) with OAuth 2.1 + Bearer auth.
 * Works natively with Gemini (web + mobile), Claude, Antigravity, ChatGPT/Codex, and Chrome extensions.
 */
export async function mcpAction({
  request,
  env,
  ctx,
}: {
  request: Request;
  env: Env;
  ctx?: ExecutionContext;
}): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return mcpOptionsAction();
  }
  if (request.method === 'DELETE') {
    return new Response(null, { status: 204, headers: { ...NO_STORE, ...mcpCorsHeaders() } });
  }
  const userId = await tokenUser(request, env);
  if (!userId) {
    return mcpUnauthorized(request);
  }
  if (request.method !== 'POST') {
    return new Response(null, {
      status: 405,
      headers: { ...NO_STORE, ...mcpCorsHeaders(), allow: 'POST, DELETE, OPTIONS' },
    });
  }

  let parsedBody: ReturnType<typeof jsonRpcBodySchema.safeParse>;
  try {
    parsedBody = jsonRpcBodySchema.safeParse(await request.json());
  } catch {
    return Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error: invalid JSON.' } },
      { status: 400, headers: { ...NO_STORE, ...mcpCorsHeaders() } },
    );
  }
  if (!parsedBody.success) {
    return Response.json(
      { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request.' } },
      { status: 400, headers: { ...NO_STORE, ...mcpCorsHeaders() } },
    );
  }

  const context = { request, env, userId, ctx };
  if (Array.isArray(parsedBody.data)) {
    const replies = (await Promise.all(parsedBody.data.map((msg) => handleJsonRpcMessage(msg, context)))).filter(
      (reply): reply is JsonRpcReply => reply !== null,
    );
    if (replies.length === 0) {
      return new Response(null, { status: 202, headers: { ...NO_STORE, ...mcpCorsHeaders() } });
    }
    return Response.json(replies, { headers: { ...NO_STORE, ...mcpCorsHeaders() } });
  }

  const reply = await handleJsonRpcMessage(parsedBody.data, context);
  if (reply === null) {
    return new Response(null, { status: 202, headers: { ...NO_STORE, ...mcpCorsHeaders() } });
  }
  return Response.json(reply, { headers: { ...NO_STORE, ...mcpCorsHeaders() } });
}
