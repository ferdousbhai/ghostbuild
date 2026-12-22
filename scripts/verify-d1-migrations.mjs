import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runVerifierIfMain } from './run-verifier.mjs';

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const migrationNamePattern = /^(\d{4})_[a-z0-9]+(?:_[a-z0-9]+)*\.sql$/;

// Every migration is pinned by its SHA-256 checksum, so one that may have been applied can never be edited, and a
// new one ships only once its checksum is recorded here. Changes stay additive (expand/contract safe) unless the
// migration is named in its directory's `contractAllowlist`, the reviewed exceptions; the checksum pins what was
// reviewed.
const migrationPolicies = [
  {
    directory: 'migrations',
    checksums: {
      '0001_ghostbuild.sql': 'b4ea60ce99e8dafacafc566cdbbf9efdd7668963072b8b5f0860b4cdd8ebdb7a',
      '0002_user_computer_runtimes.sql': 'a9056622b927693b1dbe19669a6442af96388e8ca8b7ca1e55d1e087419ea3ed',
      '0003_launch_controls.sql': 'a9aaab709aabf2db221379e2449c78602aa1d44730f0d9984f185fa2dbad4bd3',
      '0004_remove_legacy_workspace_runtime.sql': 'fd0a0a6a4297ccc046216ff11216bb217afaaeb399548501a2581f7e4450ae5f',
      '0005_runtime_provisioning_leases.sql': '2e485f09167d3a71bf12d20729933be5da35fd25ce91f613a0d6964b2be62c07',
      '0006_remove_launch_controls.sql': '48cb5986ca4291a46609b4714747878adb197dea2024d6c0a8bdd817327bb99f',
      '0007_upstream_monitor_runs.sql': 'f89ee7f275f15543cdf0e96c4bb78acafc8419c0dacb946b96f9d9e53dbe439b',
      '0008_remove_upstream_monitor_runs.sql': '1ca903265be41d756da88c11dcebdec0547309bf4f5fc24c82b2fd9b9f295112',
      '0009_builder_skill_sync.sql': '22d04accde975bceee06ddba21343ff560b31582ab44235017c924daf5a752bf',
      '0010_daily_maintenance_receipts.sql': 'b6b5185e35ed10ce4f29bb0c95b19e65a2b78039c0ae77d42ba5972300244748',
      '0011_reconcile_skipped_listings.sql': '2041b644d89494af371aa6dc9f87d77df9681f55c76d93aa58ae5e7d9c563192',
      '0012_remove_builder_skill_sync.sql': '5731448cabed0deec30178e99a87419103d1f9a96ca1ecbc6bdc5d36ecf1a708',
      '0013_user_workspace_runtime_resources.sql': '7e62570b5855931557058c1bcf9561b61c6ea90ba34bdf6efb88b5c7c1609fd9',
      '0014_workspace_runtime_upgrade_deferral.sql': '1a9e1598b98fb487bb065f3b6574a6045ed4e76e9d88089d8a111f91b62311b1',
      '0015_workspace_runtime_image_digest.sql': '215c693d9dfb3c726559a6dc218f0cdf6f22d5eec8788dd376853c4868dc2748',
      '0016_cloudflare_oauth_grants.sql': '6e5ef8504184115c70e344f2fdd86c8adc3dfb78becb50cddfe5bf315ff174f9',
      '0017_drop_granted_scopes_json.sql': 'afd3fdd37bc396fea58da077118a9da38d99aaab764994910ab1141829f2501f',
      '0018_remove_user_workspace_runtime_resources.sql':
        'd7f9e902632e82e7750e6bfd4cd986d981a14b4199188f1bdc00f17e79664918',
      '0019_remove_dead_control_plane_schema.sql': 'cf136090e98b908ec89166f224a7416381d4d67feffe8f12058f041c3d35073a',
      '0020_member_sign_in.sql': 'b5b04da2845b9f4d03dcd2df2f438fb11076091b00a4c031f8197ec41fd6d82e',
      '0021_organizations.sql': 'c181f20c983af3a41e36fb9723d9e4987b2e997cef044ae814e22ac1d6421f61',
      '0022_github_projects.sql': '3e9b4e9192a53c49be52bf185822dd5f4b946f554b43297168ef7e7eec94da0a',
      '0023_production_requests.sql': '8a3e6faa722489cac40a96f93a7e282013e0122966472c114e516482e7f92014',
      '0024_invite_projects.sql': '35fc087ca702efb95141a43fa845fdb8fdcb1aa9ecdb81b3028cedd13f67e404',
      '0025_production_request_drafts.sql': '48d36c51d715d702696740fc2221aff6dc1ba73d98b3b9d5b0883dc81a15a24c',
      '0026_invite_drafts.sql': '7727a243df91e2ebd84a465dbd43d173d75f32ae9dc483ebdf5451ef82a55651',
      '0027_ai_gateway_content_logging.sql': '1ce6663769be8183f49933e933aa1499b84f26527f46942f125e8b67d6810e25',
      '0028_workspace_runtime_upgrade_window.sql': '1ab6abb5acb8e4874a450bb4b2590cb39563c8e0f0d98f699dcc363e53692b9c',
      '0029_default_builder_model.sql': '92f8da314979083b5a3139cc5e0a6f7b9cff32409bf1dac5bbb9bdb529a21fc5',
      '0030_organization_quota_events.sql': 'a840b9ffea1d8a68bfc003faa5df6a67ef0738b91b3e099e9eb558172ce62d5a',
      '0031_drop_ai_billing_enabled.sql': '759babf4f25026871c9b86d77e8a3dae707e0309184dabb81f213dac287b902c',
      '0032_drop_oauth_grant_columns.sql': '4a5d586765bae8eb120962aaed96ef487a74f4cb69cb7d9b6a6a5fe69bb3824a',
      '0033_artifact_projects.sql': '90c7a266c7e4b92d045c1072eaa32c7bf7cdb6323423f497abff3fd64ce5866f',
      '0034_github_installations_per_account.sql': '048d63a3efd77be1f33b81241c841abf7176b49145338ea6655b734ae4343618',
      '0035_cloudflare_authorizations.sql': '85af7ceb277998492e72fc73524960b7ff1250fd5a3aa39324639a7eea6d25be',
      '0036_allowed_builder_models.sql': '4ab08907c7b295feab5ff1f375f2ae979b3ea16bf3648d29c0c00d8a37f1cb48',
      '0037_clear_space_credential_handles.sql': 'ed6c3ba2543744b3e0e9245e6dbffde25b2c507f461bf4494b959f0cca4ec3c6',
      '0038_project_site_frameable.sql': 'd0f8115dc856d919efac78055c02a00b6c046d3aee22df751f3cdfa8462918cd',
      '0039_uploaded_projects.sql': '6834dac950369636d41a810841816b817f78e387c270cda8d0d1ff4c8aaae76e',
      '0040_cloudchef_deploys.sql': '998feb5f942e5a9f2a74357ff9d67525e0ab2fdb3e9645eb3b12fa32abdce31b',
      '0041_deployment_steps.sql': '4d1c4b47b31c56d9c91cfbcec195a4c0144ad160c6bae65fa265c89176cd64c5',
      '0042_command_line_tokens.sql': '502949c032ecb59a7ec1aa2b2673f52bbba6786ae81ea88a5b154151d59400ff',
      '0043_command_line_logins.sql': 'd23f910c28ed098dafe79f204f1a5c337205f123765e2ac10ee6c298b752f113',
      '0044_usernames_and_project_names.sql': '7afddbde67bc6c0e772baa8c1913efbb1729f702d3111a8d5f376183d3240314',
      '0045_public_projects_and_copies.sql': '3d13ba3566414a00adad5cdf8a2817e11cd25ec861a0dcc5dc8bd0dc5c8f76d0',
      '0046_apps.sql': '8316793cea4e79accd2289e03f70df809dd2902c26b06113b62aee4444f8dfd5',
      '0047_approval_requests.sql': '7a6cd0e2b99fe965f75337de75807fe5b9a16ee4bd16b21ea6c1b0f5b44ac8dc',
      '0048_drop_unused_request_storage.sql': '4f70f804b55f95534d9863579ce07c682c1c177d435270196c2570f432c47b0a',
      '0049_drop_connection_authorization_copies.sql':
        '6ce622590c9dc91b2871ed7eb244c73ca4d2dd94252c54947348df4446f40c42',
      '0050_main_rewrites.sql': '3d88d56295630ab8a5fdfbc87e5f27d155353d9881d3397ab80bfa5bc030f2de',
      '0051_approval_request_sources.sql': 'bc4c7b8122fbf412874fa9315bbfb8fb3be087f38d22e9a3db3895ce53afbe46',
      '0052_main_pushes.sql': '052c3fea4be25ca07f61774a594d0496b8fa7d0a48b0c44a49ad3e3c7b918a48',
      '0053_github_authorization_installations.sql': 'eb492583048f308720c457edc34a1b6b99ddda95a029bd7f49282a864d0567a4',
      '0054_project_visits.sql': 'c6f7866ea570d6e3717eb92ef6b3f333fbb4efebe26bf491c3dcc581d843e305',
      '0055_chat_projects.sql': 'dad4c9ca3ee67540493c250868757259066241ab71febf77ec1ab350a3f9eb78',
      '0056_showcase.sql': '975bd7ccf50ae6ed0b7cfe88a7dd27d0dd943902a5b2816e380c936650549e03',
      '0057_drop_old_app_publishing.sql': 'e59a64acc113ed30450f371270832b99c7b013506408e89dd7f9d17fb2835455',
      '0058_post_reels.sql': '63ce83c460a1a47e5723cb6a8c5d9d67b0e03da379b6fd68cc78d52f082016d3',
      '0059_project_shares.sql': '7963ab2750ab7a2ebe5f3042592d3e731368500242b4fb7947f5feaaa341e5f7',
      '0060_managed_space_waitlist.sql': 'd41dd6db0d1455ccd90327c13ee50d7b9fb0738d7a5179791f74efc3a1997822',
      '0061_project_slug_redirects.sql': '3bf40c5ff4960cf7361062cdfc130f1d6d60eea4170fe5fa4941c688960f0ace',
      '0062_move_requests.sql': 'bdc3a218a8beaa9dacb94222b3749c81cde3c3753ad362248c99c1ed0fa9760f',
      '0063_comment_threads.sql': '9f1f408d1980e175dae98c627aea4dcb4455cbd0a47764f1b93382457103c084',
      '0064_mention_requests.sql': '3fde0a9e09b0769d65b5a907fe807c8dd751f96fe9a71ef995987a2f8de2a375',
      '0065_thread_runs_without_answering.sql': '5952d49d0fccfbac9a7a3192be38ee535e22f92d3b52a922b6178a0e495454c4',
      '0066_private_posts.sql': 'e4a859d4e93ed4c419a78bad161528e631b4da30b658958e10b9035bfd9a2427',
      '0067_offered_change_preview.sql': '9ee08b3dc8d3adc783836bbd2d4473c0b807a29fcd498e36d0c3f7f8f7f5a7fa',
      '0068_managed_subscriptions.sql': '7804fd4e67b3e12d6f4209d380c5c61840f580ad7d41ec3dcf1476c57f9a6961',
      '0069_container_usage.sql': '4dff45ba2a817135dd8b7474831e295ec6b9e35e65fd3aeaa68f39e247ac47b9',
      '0070_managed_spaces.sql': '3123adf72618edf5e924667fe118f27099678d17c17c80c8ac1a8bcfd64c27e0',
      '0071_space_credit_purchases.sql': 'a76305080a38dd54d4222850f9b0253a494a603b8823d13035fbca008857fe31',
      '0072_space_domains.sql': '17762314b4e4cbd0b8645c9a1e8c6bf810a79d52b7335ed6cbfc5e5ea2012a81',
      '0073_space_seats.sql': '1723ca2fb0f7f9412fb59270d95566df68cd8f75ab5deb8073ff8e5daef10c3b',
      '0074_personal_spaces.sql': '84cfd491698fc2bb393fdbd2029577291574b19a25ae0cc5aee05213b730f691',
      '0075_close_managed_spaces.sql': '663432c94b1aed865f6a4fab9ac3ad1aef7a0cc96a88ee77f673a986f7ac677d',
      '0076_drop_managed_space_storage.sql': '40c7cfb641223111ac3130d7d636b8f79f3bcea640a85e76c36dc68c63439475',
      '0077_collaborator_publishes.sql': '55386d76cabb12a364b7d3fc9b1952c8bff3ae4bbc67c29ce3ce28081ca657f7',
      '0078_shared_into_the_owners_account.sql': 'e54ef6ca5d5f90dbe3d1496ebf97835561f7267690e18262619ec93b6da4e470',
      '0079_drop_project_shares.sql': '91fba1cacbf69aadbd4e3f03536e3972453d99d4cbd5006f2431b41c109ba673',
      '0080_drop_space_invites.sql': 'b79894b9cba07ec36bb4682659bb89cc3b132b04cc150db3c6e346284558c8d4',
      '0081_one_space_per_account.sql': '40089c58e37dbc01772ee0b7905722414b51488224e2ce66e1eac7dad6605e9b',
      '0082_accounts_by_name.sql': 'd8db948d1cb2d781063180420309b52ea6d87b0b6f2297c7eed78c1d9fa49455',
      '0083_followed_posts_and_whole_replies.sql': '9251a1ccd2d8085b9f18754faec1121a6f92ee3ec86581bc180b8273605a02ac',
      '0084_every_project_published_by_cloudchef.sql':
        '96d0279ad239e64875a32429c907b6b050d820b34569e3de17c3a504a8c1838f',
      '0085_account_runtimes.sql': 'cf202167a0e6cce38d104a9055e41124490dccf5decbf843ee8aa80c5c132c02',
      '0086_drop_legacy_workspace_tables.sql': '05189f26c6b94c30f5134142b57c674bb1007f5462c66de0017f7dc9626f3803',
      '0087_code_first_projects.sql': 'b3e77b7f1ea50ae69127a64953d07132a81b4739af4557efd1e056eb97495b04',
      '0088_managed_platform.sql': '7db59e4507a8d873b7dd5d1ccb2e29543d6045d834e6720fa67fe5ebf73d2a8c',
      '0089_visual_showcase.sql': '3ebf2e1b682c20b1f2d842930780499192a5451294a7f4f4f413c91cd7c926c0',
      '0090_hosting_plans_and_billing.sql': 'a4536940cd0ae83d3d88087c230913b9c946f6276f7ebbd52253f8effe901370',
      '0091_mcp_oauth.sql': 'f4226a8b5763829e458159e9724e61c69129f05c640c1e9fc9e82ebfef8005f3',
      '0092_scale_tier_and_usage_monitor.sql': 'e3024e5ff5524fbf72b6b2490fd354f713902c10153631463e7c348aa7e4d309',
      '0093_mcp_oauth_tokens.sql': '7ccad47ebe2b5c3e71568f8adc844a5d5757523d48612417e5c6796e6430a1f5',
      '0094_funnel_events.sql': '5ecc006a75d1dce6f677682ee6d39e9ba90796cc445aaed32132dc463a923959',
      '0095_no_card_trial.sql': 'd712a926e5118aae943deeec4e208f84981d7081dac7e81f4ae16955b9a02f9b',
    },
    contractAllowlist: [
      // Explicit pre-launch clean break: the Computer locator replaced this
      // unused table, and keeping it would preserve a false compatibility path.
      '0004_remove_legacy_workspace_runtime.sql',
      // Full launch removes the default-off gate that blocked automatic provisioning.
      '0006_remove_launch_controls.sql',
      // Operator receipts moved to the retired private operator database.
      '0008_remove_upstream_monitor_runs.sql',
      // No code reads these tables once skills stop being mirrored; the sync that wrote them is gone.
      '0012_remove_builder_skill_sync.sql',
      // The legacy capability column: 0016 split capabilities from OAuth scopes and the pre-launch
      // dual-write was removed, so nothing reads or writes it.
      '0017_drop_granted_scopes_json.sql',
      // Workspace resource names are derived from the account and user, so the record this table
      // kept is recomputable and its writer and reclamation path are gone.
      '0018_remove_user_workspace_runtime_resources.sql',
      // The daily-maintenance receipts, the reconcile-sweep receipts and the provisioning-lease and
      // upgrade-deferral columns all lost their last reader and writer with the workspace-lifecycle
      // simplification.
      '0019_remove_dead_control_plane_schema.sql',
      // A connection can belong to an organization, and a runtime is keyed by (user, connection): SQLite
      // can't relax NOT NULL or change a primary key in place, so both tables are rebuilt with every row
      // copied. The runtime rows step aside first so dropping the connections can't cascade to them.
      '0021_organizations.sql',
      // Whether a connection bills Workers AI is derived from its granted capabilities. The deploy that
      // ships this no longer names the column, so it is applied after that deploy: until then the
      // column's default covers the new code's writes, and the previous code still finds it.
      '0031_drop_ai_billing_enabled.sql',
      // A connection's grant is its confirmed scope IDs alone; the release before this one stopped naming the
      // capability, requested-scope, profile, status and grant-time columns.
      '0032_drop_oauth_grant_columns.sql',
      // Projects move to Artifacts and belong to a connection: SQLite can't relax NOT NULL, rename columns
      // with their constraints, or change a primary key in place, so the project, access, production
      // request and GitHub tables are rebuilt with every row copied. The access grants and requests step
      // aside first so dropping the projects can't cascade to them.
      '0033_artifact_projects.sql',
      // A connection's GitHub App installations become one row per GitHub account: SQLite can't change a
      // primary key in place, so the table is rebuilt with every row copied, without the unnamed org_id.
      '0034_github_installations_per_account.sql',
      // Projects record what they were made from (`created_from`: github, zip or draft) in place of `origin`,
      // which must stop being required: SQLite can't relax NOT NULL or a CHECK in place, so the project table
      // is rebuilt with every row copied. The access grants and production requests step aside first, as in
      // 0033, so dropping it can't cascade to them.
      '0039_uploaded_projects.sql',
      // Rebuilds org_projects for public projects and copies (created_from's CHECK gains 'copy'), dropping the
      // `origin` column and rollout triggers 0039 and 0040 left for the release after; its dependents step aside.
      '0045_public_projects_and_copies.sql',
      // GitHub approval states and production requests' snapshot and claim columns, unread since drafts are approved
      // into their own Artifacts repository.
      '0048_drop_unused_request_storage.sql',
      // The connection's copies of its account's authorization and their rollout triggers, unread since 0035/0037.
      '0049_drop_connection_authorization_copies.sql',
      // Rebuilds org_projects so created_from's CHECK gains 'chat' (an app made in a chat); its dependents step aside.
      '0055_chat_projects.sql',
      // Chat apps and production requests, unnamed since every project publishes by pushing to its repository.
      '0057_drop_old_app_publishing.sql',
      // Notifications' kind CHECK gains 'project_shared', and a project column: SQLite can't change a CHECK in place, so
      // the table is rebuilt with every row copied in order. Nothing references it.
      '0059_project_shares.sql',
      // Notifications' kind CHECK gains the thread kinds, and a comment column: rebuilt with every row copied in order,
      // as in 0059. Every existing comment becomes an open thread, numbered and followed (whole-table UPDATE and
      // INSERT ... SELECT), which is additive.
      '0063_comment_threads.sql',
      // thread_runs' answering_id and answering_since, unread since 0064 moved each mention to mention_requests: a
      // foreign-key column can't be dropped in place, so the table is rebuilt with every row copied. Nothing references it.
      '0065_thread_runs_without_answering.sql',
      // CloudChef stopped running spaces in its operator's account: the subscription, credit, domain and Stripe
      // receipt records are emptied (whole-table DELETE), since the release this ships with reads none of them.
      '0075_close_managed_spaces.sql',
      // The tables and columns 0075 emptied: the release before this one names none of them.
      '0076_drop_managed_space_storage.sql',
      // The shares 0078 moved into their projects' accounts: the release before this one names the table nowhere.
      '0079_drop_project_shares.sql',
      // Space invites and the counts that limited them: the release before this one names neither table.
      '0080_drop_space_invites.sql',
      // Drops only space_merges, a working table it makes itself to pair each space with the one it folds into.
      '0081_one_space_per_account.sql',
      // Notifications gain the kind 'followed_posted': a CHECK can't be changed in place, so the table is rebuilt
      // with every row copied, as in 0063; nothing references it. Every existing post is marked as already
      // announced (whole-table UPDATE of a new column), which is additive.
      '0083_followed_posts_and_whole_replies.sql',
      // Every project is published by CloudChef's own builder: which builder a project has, and the Worker
      // Workers Builds built it into, are no longer recorded. The release before this one stopped naming both
      // columns, so nothing reads or writes them.
      '0084_every_project_published_by_cloudchef.sql',
      // Hosted workspace harness and per-user runtime tables, superseded by account_runtimes (0085).
      '0086_drop_legacy_workspace_tables.sql',
      // Social showcase tables retired in the pivot to code-first projects (likes, follows, screenshot media).
      '0087_code_first_projects.sql',
      // Widens hosting_subscriptions.plan CHECK to include 'scale' ($50/mo): SQLite cannot alter a CHECK in place, so
      // the table is rebuilt with every row copied in order; nothing references it.
      '0092_scale_tier_and_usage_monitor.sql',
    ],
  },
];

function sha256(content) {
  return createHash('sha256').update(content).digest('hex');
}

function stripSqlCommentsAndLiterals(sql) {
  let output = '';
  let state = 'normal';

  for (let index = 0; index < sql.length; index += 1) {
    const character = sql[index];
    const next = sql[index + 1];

    if (state === 'line-comment') {
      if (character === '\n') {
        state = 'normal';
        output += '\n';
      } else {
        output += ' ';
      }
      continue;
    }
    if (state === 'block-comment') {
      if (character === '*' && next === '/') {
        output += '  ';
        index += 1;
        state = 'normal';
      } else {
        output += character === '\n' ? '\n' : ' ';
      }
      continue;
    }
    if (state !== 'normal') {
      const terminator =
        state === 'single-quote' ? "'" : state === 'double-quote' ? '"' : state === 'backtick' ? '`' : ']';
      if (character === terminator) {
        if (state !== 'bracket' && next === terminator) {
          output += '  ';
          index += 1;
        } else {
          output += ' ';
          state = 'normal';
        }
      } else {
        output += character === '\n' ? '\n' : ' ';
      }
      continue;
    }

    if (character === '-' && next === '-') {
      output += '  ';
      index += 1;
      state = 'line-comment';
    } else if (character === '/' && next === '*') {
      output += '  ';
      index += 1;
      state = 'block-comment';
    } else if (character === "'") {
      output += ' ';
      state = 'single-quote';
    } else if (character === '"') {
      output += ' ';
      state = 'double-quote';
    } else if (character === '`') {
      output += ' ';
      state = 'backtick';
    } else if (character === '[') {
      output += ' ';
      state = 'bracket';
    } else {
      output += character;
    }
  }

  return output;
}

function topLevelTokens(statement) {
  const tokens = [];
  let depth = 0;
  for (const match of statement.matchAll(/[A-Za-z_]+|[()]/g)) {
    const value = match[0].toUpperCase();
    if (value === '(') {
      depth += 1;
    } else if (value === ')') {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0) {
      tokens.push(value);
    }
  }
  return tokens;
}

function hasUnboundedMutation(statement, mutation) {
  const tokens = topLevelTokens(statement);
  const mutationIndex = tokens.indexOf(mutation);
  return mutationIndex !== -1 && !tokens.slice(mutationIndex + 1).includes('WHERE');
}

export function findUnsafeD1MigrationOperations(sql) {
  const sanitized = stripSqlCommentsAndLiterals(sql);
  const operations = new Set();

  if (/\bDROP\s+(?:TABLE|INDEX|VIEW|TRIGGER)\b/i.test(sanitized)) {
    operations.add('DROP removes schema in place');
  }
  if (/\bALTER\s+TABLE\b[^;]*\bRENAME\s+(?:TO|COLUMN)\b/i.test(sanitized)) {
    operations.add('ALTER TABLE RENAME rewrites schema in place');
  }
  if (/\bALTER\s+TABLE\b[^;]*\bDROP\s+(?:COLUMN|CONSTRAINT)\b/i.test(sanitized)) {
    operations.add('ALTER TABLE DROP removes schema in place');
  }
  if (/\b(?:INSERT\s+OR\s+REPLACE|REPLACE)\s+INTO\b/i.test(sanitized)) {
    operations.add('REPLACE can delete conflicting rows');
  }
  if (/\bPRAGMA\s+(?:main\.)?writable_schema\b/i.test(sanitized)) {
    operations.add('PRAGMA writable_schema bypasses schema safety');
  }
  if (/\bPRAGMA\s+(?:main\.)?foreign_keys\s*=\s*(?:OFF|0)\b/i.test(sanitized)) {
    operations.add('PRAGMA foreign_keys = OFF bypasses referential integrity');
  }

  for (const statement of sanitized.split(';')) {
    if (hasUnboundedMutation(statement, 'UPDATE')) {
      operations.add('UPDATE without a top-level WHERE rewrites every row');
    }
    if (hasUnboundedMutation(statement, 'DELETE')) {
      operations.add('DELETE without a top-level WHERE removes every row');
    }
  }

  return [...operations];
}

export function findD1MigrationSafetyErrors(migrations, options) {
  const { directory, checksums, contractAllowlist = [] } = options;
  const errors = [];
  const byName = new Map(migrations.map((migration) => [migration.name, migration.content]));

  for (const [name, expectedDigest] of Object.entries(checksums)) {
    const content = byName.get(name);
    if (content === undefined) {
      errors.push(`${directory}/${name} is checksum-tracked D1 migration history and must not be removed.`);
    } else if (sha256(content) !== expectedDigest) {
      errors.push(
        `${directory}/${name} is checksum-tracked D1 migration history and must remain immutable; add a new additive migration instead.`,
      );
    }
  }

  const versioned = [];
  for (const migration of migrations) {
    const match = migrationNamePattern.exec(migration.name);
    if (!match) {
      errors.push(`${directory}/${migration.name} must use the NNNN_lowercase_name.sql migration format.`);
      continue;
    }
    if (!Object.hasOwn(checksums, migration.name)) {
      errors.push(`${directory}/${migration.name} must have an exact SHA-256 checksum entry before it can ship.`);
    }
    versioned.push({ ...migration, version: Number.parseInt(match[1], 10) });
  }

  versioned.sort((left, right) => left.version - right.version || left.name.localeCompare(right.name));
  let expectedVersion = 1;
  for (const migration of versioned) {
    if (migration.version !== expectedVersion) {
      errors.push(
        `${directory}/${migration.name} must be migration ${String(expectedVersion).padStart(4, '0')} so D1 history stays contiguous.`,
      );
      expectedVersion = migration.version;
    }
    expectedVersion += 1;
    const unsafeOperations = findUnsafeD1MigrationOperations(migration.content);
    if (!contractAllowlist.includes(migration.name)) {
      for (const operation of unsafeOperations) {
        errors.push(
          `${directory}/${migration.name} is not expand/contract safe: ${operation}; stage the additive replacement before a separately reviewed contract exception.`,
        );
      }
    } else if (unsafeOperations.length === 0) {
      errors.push(`${directory}/${migration.name} has an unnecessary contract allowlist entry; remove the exception.`);
    }
  }

  for (const name of contractAllowlist) {
    if (!Object.hasOwn(checksums, name) || !byName.has(name)) {
      errors.push(
        `${directory}/${name} contract allowlist entry must reference an existing checksum-tracked migration.`,
      );
    }
  }

  return errors;
}

function readMigrations(repositoryRoot, directory) {
  const path = resolve(repositoryRoot, directory);
  return readdirSync(path)
    .filter((name) => name.endsWith('.sql'))
    .map((name) => ({ name, content: readFileSync(resolve(path, name), 'utf8') }));
}

export function verifyD1MigrationSafety(repositoryRoot = rootDir) {
  return migrationPolicies.flatMap(({ directory, checksums, contractAllowlist }) =>
    findD1MigrationSafetyErrors(readMigrations(repositoryRoot, directory), { directory, checksums, contractAllowlist }),
  );
}

runVerifierIfMain(import.meta.url, verifyD1MigrationSafety);
