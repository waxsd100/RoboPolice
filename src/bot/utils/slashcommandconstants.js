// The slash commands, as registered with Discord (/setcmds). Each description and choice is in
// English, with a Japanese translation that Discord shows to Japanese clients
// (description_localizations, name_localizations); the replies follow the client's language too
// (utils/i18n.js).
const ERIS_CONSTANTS = require('eris').Constants
const { STRING, INTEGER, BOOLEAN, USER, CHANNEL, ROLE, SUB_COMMAND, SUB_COMMAND_GROUP } = ERIS_CONSTANTS.ApplicationCommandOptionTypes

// A description in English and Japanese.
const describe = (en, ja) => ({ description: en, description_localizations: { ja } })
// A choice, named in English and Japanese.
const choice = (value, en, ja) => ({ name: en, name_localizations: { ja }, value })

// The events /help explains (Discord takes at most 25 choices).
const HELP_EVENTS = [
  ['channelCreate', 'Channel Create', 'チャンネル作成'],
  ['channelUpdate', 'Channel Update', 'チャンネル更新'],
  ['channelDelete', 'Channel Delete', 'チャンネル削除'],
  ['guildBanAdd', 'Member Banned', 'メンバーBAN'],
  ['guildBanRemove', 'Member Unbanned', 'メンバーBAN解除'],
  ['guildRoleCreate', 'Role Create', 'ロール作成'],
  ['guildRoleDelete', 'Role Delete', 'ロール削除'],
  ['guildRoleUpdate', 'Role Update', 'ロール更新'],
  ['guildUpdate', 'Server Settings Change', 'サーバー設定変更'],
  ['guildEmojisUpdate', 'Server Emojis Change', 'サーバー絵文字変更'],
  ['messageDelete', 'Message Delete', 'メッセージ削除'],
  ['messageDeleteBulk', 'Bulk Message Delete', 'メッセージ一括削除'],
  ['messageUpdate', 'Message Edit', 'メッセージ編集'],
  ['guildMemberAdd', 'Member Join', 'メンバー参加'],
  ['guildMemberKick', 'Member Kick', 'メンバーキック'],
  ['guildMemberRemove', 'Member Leave', 'メンバー退出'],
  ['guildMemberNickUpdate', 'Member Nickname Update', 'ニックネーム変更'],
  ['guildMemberUpdate', 'Member Role Add/Remove', 'ロール付与・剥奪'],
  ['guildMemberVerify', 'Member Gate Verify', 'メンバー認証通過'],
  ['voiceChannelLeave', 'Voice Channel Leave', 'ボイス退出'],
  ['voiceChannelJoin', 'Voice Channel Join', 'ボイス参加'],
  ['voiceChannelSwitch', 'Voice Channel Moved', 'ボイス移動'],
  ['voiceStateUpdate', 'Member Voice Muted/Deafened', 'ボイスミュート'],
  ['presenceUpdate', 'Custom Status Update', 'カスタムステータス変更']
]

exports.commands = [
  {
    name: 'help',
    ...describe('How to use the bot: initial setup, AI mention features, and what each log event records', 'BOT の使い方（初期設定、AIメンション機能、各ログイベントの内容）'),
    options: [
      {
        type: STRING,
        name: 'event',
        ...describe('What a log event records', 'ログイベントで記録される内容'),
        choices: HELP_EVENTS.map(([value, en, ja]) => choice(value, en, ja))
      },
      {
        type: STRING,
        name: 'guide',
        ...describe('Guides for setting up logging and using AI mentions', '初期設定・ログ設定やAIメンションの使い方ガイド'),
        choices: [
          choice('usage', 'Usage & Initial Setup', '使い方・初期設定'),
          choice('assistant', 'AI Mention, Events & Forums', 'AIメンション・イベント・フォーラム')
        ]
      }
    ]
  },
  {
    name: 'setup',
    dm_permission: false,
    ...describe('Set the bot up: check status, choose log events, and configure the AI assistant', 'BOT の初期設定・確認（ステータス診断、記録するログ、AI の返事の設定）'),
    options: [
      {
        type: SUB_COMMAND,
        name: 'status',
        ...describe('Check current setup status, required permissions, and quick setup menus', '初期設定の状況・必要な権限の診断と、ログ・AI設定メニューを表示する')
      },
      {
        type: SUB_COMMAND,
        name: 'via_presets',
        ...describe('Choose events in groups (members joining, messages, roles, channels…)', 'イベントをまとめて選ぶ（参加・メッセージ・ロール・チャンネルなど）')
      },
      {
        type: SUB_COMMAND,
        name: 'via_individual_event',
        ...describe('Choose events one by one', 'イベントを1つずつ選ぶ')
      },
      {
        type: SUB_COMMAND,
        name: 'list',
        ...describe('List the channels each event is logged to (/stoplogging to stop)', 'イベントごとの出力先チャンネルを表示する（止めるには /stoplogging）')
      },
      {
        type: SUB_COMMAND,
        name: 'assistant',
        ...describe('How the assistant replies: as the streamer or the bot, reply length, streams as events', 'AI の返事の設定（話し方、返事の長さ、配信・新着動画のイベント登録）')
      }
    ]
  },
  {
    name: 'stoplogging',
    dm_permission: false,
    ...describe('Stop logging to a channel (or everywhere)', 'チャンネルへのログ出力を止める（またはすべて止める）'),
    options: [
      {
        type: CHANNEL,
        name: 'channel',
        ...describe('The channel to stop logging to (this one if left out)', '出力を止めるチャンネル（省略するとこのチャンネル）'),
        channel_types: [0, 2, 4] // text, voice, category
      },
      {
        type: STRING,
        name: 'other',
        ...describe('Stop logging everywhere', 'すべての出力を止める'),
        choices: [choice('everything', 'Stop logging everything, everywhere', 'すべてのチャンネルへの出力を止める')]
      }
    ]
  },
  {
    name: 'ignorechannel',
    dm_permission: false,
    ...describe('Leave a channel out of the logs, or bring it back', 'チャンネルをログの対象から外す（もう一度で戻す）'),
    options: [
      {
        type: CHANNEL,
        name: 'channel-to-ignore',
        ...describe('The channel (this one if left out)', '対象のチャンネル（省略するとこのチャンネル）'),
        channel_types: [0, 2, 4] // text, voice, category
      },
      {
        type: STRING,
        name: 'optional',
        ...describe('List or reset the channels left out', '対象外のチャンネルを表示・リセットする'),
        choices: [
          choice('list', 'List the channels left out', '対象外のチャンネルを表示'),
          choice('reset', 'Bring every channel back', 'すべてのチャンネルを対象に戻す')
        ]
      }
    ]
  },
  {
    name: 'logbots',
    dm_permission: false,
    ...describe('Whether edits and deletions of other bots\' messages are logged (default: no)', '他の BOT のメッセージの編集・削除もログに出すかを切り替える（初期値: 出さない）')
  },
  {
    name: 'persona',
    dm_permission: false,
    ...describe('Whether the assistant speaks as the streamer here (shows the setting if left out)', 'AI が配信者として話すかを切り替える（省略すると今の設定を表示）'),
    options: [{
      type: BOOLEAN,
      name: 'streamer',
      ...describe('True: as the streamer (default), False: as the server\'s bot', 'True: 配信者として（初期値）、False: サーバーの BOT として'),
      required: false
    }]
  },
  {
    name: 'replylength',
    dm_permission: false,
    ...describe('How long the assistant\'s replies are here (shows the setting if left out)', 'AI の返事の長さを変える（省略すると今の設定を表示）'),
    options: [{
      type: STRING,
      name: 'length',
      ...describe('long: up to about 500 characters (default), normal: fitted to the talk, short: brief', 'long: 長め（500文字程度まで、初期値）、normal: 内容に合わせる、short: 短め'),
      required: false,
      choices: [
        choice('long', 'long (default, up to ~500 characters)', '長め（初期値、500文字程度まで）'),
        choice('normal', 'normal (fitted to what was said)', '内容に合わせる'),
        choice('short', 'short (brief)', '短め')
      ]
    }]
  },
  {
    name: 'youtube',
    dm_permission: false,
    ...describe('The YouTube channels the assistant knows about (shared by every server)', 'AI が知っている YouTube チャンネル（全サーバー共通）'),
    options: [
      {
        type: SUB_COMMAND,
        name: 'sync',
        ...describe('Read the channels again (latest videos and streams; from the owner\'s servers)', 'チャンネルを読み直す（最新の動画と配信。オーナーのサーバーからのみ）')
      },
      {
        type: SUB_COMMAND,
        name: 'summarize',
        ...describe('Summarize the newest videos (or the video at url)', '新しい動画（または url の動画）の内容を要約する'),
        options: [{
          type: INTEGER,
          name: 'count',
          ...describe('How many of the newest videos (1-50, default 3)', '新しい順に何本か（1〜50、初期値 3）'),
          min_value: 1,
          max_value: 50,
          required: false
        }, {
          type: BOOLEAN,
          name: 'force',
          ...describe('Summarize again even if already summarized', '要約済みでも要約し直す'),
          required: false
        }, {
          type: STRING,
          name: 'url',
          ...describe('Summarize this video instead (any public YouTube video link)', 'この動画を要約する（公開されている YouTube 動画のリンク）'),
          required: false
        }]
      },
      {
        type: SUB_COMMAND,
        name: 'liveevents',
        ...describe('Register streams and new uploads as server events automatically', '配信と新着動画をサーバーのイベントに自動で登録する'),
        options: [{
          type: BOOLEAN,
          name: 'enabled',
          ...describe('True to turn it on, False to turn it off', 'True でオン、False でオフ'),
          required: true
        }]
      },
      {
        type: SUB_COMMAND,
        name: 'show',
        ...describe('Show what is stored', '保存している内容を表示する')
      }
    ]
  },
  {
    name: 'altcheck',
    dm_permission: false,
    ...describe('Find potential alt accounts, compare two accounts with AI, and manage auto-detection', 'サブ垢候補の探索・サーバー内スキャン・2アカウントのAI比較・自動検知の設定'),
    options: [
      {
        type: SUB_COMMAND,
        name: 'find',
        ...describe('Search for potential alt accounts matching a user (banned/kicked/left or active)', '特定ユーザーに一致するサブ垢候補を探す（BAN・キック・退出済み・既存メンバー対象）'),
        options: [{
          type: USER,
          name: 'user',
          ...describe('Target user (you can also paste a raw user ID for banned/left accounts)', '調査対象のユーザー（BAN・退出済みアカウントはユーザーIDの直接入力も可）'),
          required: true
        }]
      },
      {
        type: SUB_COMMAND,
        name: 'scan',
        ...describe('Scan the server to find suspicious alt-account pairs (BAN evasion & active members)', 'サーバー内をスキャンしてサブ垢・同一人物の疑いがあるペアを探す'),
        options: [{
          type: STRING,
          name: 'scope',
          ...describe('Which accounts to scan (default: all)', 'スキャンする対象範囲（初期値: すべて）'),
          required: false,
          choices: [
            choice('all', 'All (BAN/kick evasion + existing members)', 'すべて（BAN・キック回避＋既存メンバー同士）'),
            choice('ban_evasion', 'BAN/kick/leave evasion only', 'BAN・キック・退出アカウントとの照合のみ'),
            choice('members', 'Existing server members only', '既存メンバー同士の同一人物チェックのみ')
          ]
        }, {
          type: INTEGER,
          name: 'limit',
          ...describe('Maximum candidate pairs to show (1-10, default 5)', '表示する候補ペアの最大件数（1〜10、初期値 5）'),
          min_value: 1,
          max_value: 10,
          required: false
        }]
      },
      {
        type: SUB_COMMAND,
        name: 'compare',
        ...describe('Directly compare two accounts with heuristics and AI precision analysis', '2つのアカウントを直接比較して同一人物・サブ垢かAIで精密判定する'),
        options: [{
          type: USER,
          name: 'user1',
          ...describe('First account to compare (mention or raw user ID)', '比較するアカウント A（メンションまたはユーザーID）'),
          required: true
        }, {
          type: USER,
          name: 'user2',
          ...describe('Second account to compare (mention or raw user ID)', '比較するアカウント B（メンションまたはユーザーID）'),
          required: true
        }]
      },
      {
        type: SUB_COMMAND,
        name: 'config',
        ...describe('View or toggle automatic alt-account detection alerts for this server', 'このサーバーの自動サブ垢検知アラートのオン／オフを確認・切り替える'),
        options: [{
          type: BOOLEAN,
          name: 'enabled',
          ...describe('True to enable automatic alerts, False to disable (omit to view)', 'True で自動検知をオン、False でオフ（省略すると現在の設定を表示）'),
          required: false
        }]
      },
      {
        type: SUB_COMMAND,
        name: 'alerts',
        ...describe('Show recent alt-account detection alerts recorded in this server', 'このサーバーで記録された最近のサブ垢検知アラート履歴を表示する'),
        options: [{
          type: INTEGER,
          name: 'limit',
          ...describe('How many recent alerts to show (1-15, default 10)', '表示する件数（1〜15、初期値 10）'),
          min_value: 1,
          max_value: 15,
          required: false
        }]
      },
      {
        type: SUB_COMMAND,
        name: 'tagscan',
        ...describe('Scan members matching this server\'s Server Tag rules and apply actions', 'このサーバーのサーバータグ監視ルールに一致する在籍メンバーを一括スキャンする'),
        options: [{
          type: BOOLEAN,
          name: 'enforce',
          ...describe('True to enforce matching rules (default), False for dry-run scan only', 'True でルールに従いロール予約付与・通知（初期値）、False で一覧確認のみ'),
          required: false
        }]
      },
      {
        type: SUB_COMMAND_GROUP,
        name: 'tagrule',
        ...describe('Manage per-server watched Server Tag rules (add, remove, list)', 'このサーバーの要注意サーバータグ監視ルールを管理する（追加・削除・一覧）'),
        options: [
          {
            type: SUB_COMMAND,
            name: 'add',
            ...describe('Add or update a watched Server Tag rule for this server', 'このサーバーに要注意サーバータグ監視ルールを追加・更新する'),
            options: [
              {
                type: STRING,
                name: 'target',
                ...describe('Target origin server ID (15-22 digits) or displayed tag text', '監視対象のサーバーID（15〜22桁）または表示タグ文字列'),
                required: true
              },
              {
                type: STRING,
                name: 'match_type',
                ...describe('Match by origin server ID or displayed tag text (auto-detected if omitted)', '照合方式（省略時は数値ならサーバーID、それ以外はタグ文字列として自動判定）'),
                required: false,
                choices: [
                  choice('guild_id', 'Origin Server ID (recommended)', 'タグ元サーバーID一致（推奨）'),
                  choice('tag_text', 'Displayed Tag Text (case-insensitive)', '表示タグ文字列一致（大文字小文字無視）')
                ]
              },
              {
                type: STRING,
                name: 'action',
                ...describe('Action on match: assign role or alert only (defaults to role if role is given)', '検知時の動作（ロール指定時は自動付与、未指定時は通知のみ）'),
                required: false,
                choices: [
                  choice('role', 'Assign role after random delay + alert', 'ランダム遅延後にロール付与＋通知'),
                  choice('alert', 'Record restricted + alert only (no role)', '要注意記録＋モデレーター通知のみ')
                ]
              },
              {
                type: ROLE,
                name: 'role',
                ...describe('Role to auto-assign when action is role', '自動付与する処罰ロール（action がロール付与のとき指定）'),
                required: false
              },
              {
                type: INTEGER,
                name: 'delay_min',
                ...describe('Minimum random delay in seconds before assigning role (default 30)', 'ロール付与までのランダム遅延・最小秒数（0〜86400、初期値 30）'),
                min_value: 0,
                max_value: 86400,
                required: false
              },
              {
                type: INTEGER,
                name: 'delay_max',
                ...describe('Maximum random delay in seconds before assigning role (default 300)', 'ロール付与までのランダム遅延・最大秒数（0〜86400、初期値 300）'),
                min_value: 0,
                max_value: 86400,
                required: false
              },
              {
                type: STRING,
                name: 'note',
                ...describe('Optional staff memo shown in alerts (up to 200 chars)', 'アラートに表示するメモ（任意・最大200文字）'),
                max_length: 200,
                required: false
              }
            ]
          },
          {
            type: SUB_COMMAND,
            name: 'remove',
            ...describe('Remove a watched Server Tag rule by rule ID, server ID, or tag text', 'ルールID・サーバーID・タグ文字列を指定してサーバータグ監視ルールを削除する'),
            options: [{
              type: STRING,
              name: 'target',
              ...describe('Rule #ID, origin server ID, or tag text to remove', '削除するルールID（例: 1）、サーバーID、またはタグ文字列'),
              required: true
            }]
          },
          {
            type: SUB_COMMAND,
            name: 'list',
            ...describe('List all configured watched Server Tag rules for this server', 'このサーバーに設定されているサーバータグ監視ルール一覧を表示する')
          }
        ]
      },
      {
        type: SUB_COMMAND_GROUP,
        name: 'tokenguard',
        ...describe('Configure Token Bombing Raid defense and Discord AutoMod pre-send blocking', 'トークン爆撃荒らし対策（即時削除・処罰・バースト防御・AutoMod連携）を管理する'),
        options: [
          {
            type: SUB_COMMAND,
            name: 'status',
            ...describe('Show current Token Bombing Raid defense settings and AutoMod rule status', 'このサーバーのトークン爆撃荒らし対策の設定状況と AutoMod 連携状態を表示する')
          },
          {
            type: SUB_COMMAND,
            name: 'config',
            ...describe('Update per-server Token Bombing Raid defense settings', 'このサーバーのトークン爆撃荒らし対策設定を変更する'),
            options: [
              {
                type: BOOLEAN,
                name: 'enabled',
                ...describe('Enable or disable real-time Token Bombing Guard', 'トークン爆撃リアルタイム監視のオン／オフ'),
                required: false
              },
              {
                type: STRING,
                name: 'action',
                ...describe('Action when a Discord token is detected', 'トークン検知時のアクション'),
                required: false,
                choices: [
                  choice('delete_only', 'Delete message & alert mods only', '即時削除＋モデレーター通知のみ'),
                  choice('delete_timeout', 'Delete + timeout sender (recommended)', '即時削除＋タイムアウト（推奨）'),
                  choice('delete_role', 'Delete + assign punishment role', '即時削除＋処罰ロール付与')
                ]
              },
              {
                type: ROLE,
                name: 'role',
                ...describe('Role to assign when action is delete_role', 'action が処罰ロール付与のときに付与するロール'),
                required: false
              },
              {
                type: INTEGER,
                name: 'timeout_sec',
                ...describe('Timeout duration in seconds (60-2419200, default 86400)', 'タイムアウト秒数（60〜2419200、既定 86400=24時間）'),
                min_value: 60,
                max_value: 2419200,
                required: false
              },
              {
                type: INTEGER,
                name: 'burst_threshold',
                ...describe('Detections in window to trigger burst escalation (2-50, default 3)', 'バースト（レイド）判定しきい値件数（2〜50、既定 3）'),
                min_value: 2,
                max_value: 50,
                required: false
              },
              {
                type: INTEGER,
                name: 'burst_window_sec',
                ...describe('Sliding window in seconds for burst detection (10-3600, default 60)', 'バースト判定の時間窓（10〜3600秒、既定 60）'),
                min_value: 10,
                max_value: 3600,
                required: false
              },
              {
                type: STRING,
                name: 'burst_action',
                ...describe('Escalated containment during an active raid burst', 'バースト検知時の緊急エスカレーション処置'),
                required: false,
                choices: [
                  choice('none', 'No escalation', '昇格なし'),
                  choice('timeout', 'Escalate to timeout', 'タイムアウトへ昇格')
                ]
              },
              {
                type: BOOLEAN,
                name: 'pause_invites',
                ...describe('Pause invites & DMs for 1h via Discord Incident Actions on burst', 'バースト検知時に招待リンク・DMを1時間自動一時停止する'),
                required: false
              },
              {
                type: BOOLEAN,
                name: 'scan_attachments',
                ...describe('Inspect small text attachments for hidden Discord tokens', 'テキスト系添付ファイル内のトークンも検査する'),
                required: false
              }
            ]
          },
          {
            type: SUB_COMMAND,
            name: 'automod',
            ...describe('Create, update, or remove Discord native AutoMod pre-send token filter', 'Discord 公式 AutoMod に送信前トークンブロックルールを自動作成・更新・削除する'),
            options: [{
              type: BOOLEAN,
              name: 'remove',
              ...describe('True to remove the RoboPolice AutoMod rule (default False: create/update)', 'True で RoboPolice の AutoMod ルールを削除（省略時は作成／更新）'),
              required: false
            }]
          }
        ]
      },
      {
        type: SUB_COMMAND,
        name: 'audit',
        ...describe('Run a read-only server security audit (risky permissions, blind spots, webhooks, safety settings)', 'サーバーの危険権限・死角チャンネル・Webhook・安全設定を診断する（読取専用）')
      },
      {
        type: SUB_COMMAND_GROUP,
        name: 'shield',
        ...describe('Configure comprehensive Anti-Raid & Security Shield defenses and Trust Role auto-promotion', '総合荒らし防御シールド（外部アプリ・クロスチャンネル・乗っ取り・編集罠・一斉参加等）を設定する'),
        options: [
          {
            type: SUB_COMMAND,
            name: 'status',
            ...describe('Show all Security Shield defense settings and Trust Role status for this server', 'このサーバーの総合荒らし防御シールド設定と信頼ロール設定を表示する')
          },
          {
            type: SUB_COMMAND,
            name: 'config',
            ...describe('Update comprehensive Anti-Raid & Security Shield toggles and containment actions', '総合荒らし防御シールドの各防御機能・処置内容を変更する'),
            options: [
              {
                type: BOOLEAN,
                name: 'redact_delete_images',
                ...describe('Hide deleted attachment image previews in logs to prevent secondary suspension', '削除ログから添付画像プレビューを遮断する（二次凍結防止・既定True）'),
                required: false
              },
              {
                type: BOOLEAN,
                name: 'cross_channel_spam',
                ...describe('Detect & contain compromised-account spam across multiple channels', '乗っ取りアカウント等の複数チャンネル連投スパム検知のオン／オフ'),
                required: false
              },
              {
                type: STRING,
                name: 'cross_channel_action',
                ...describe('Containment action for cross-channel spam (no auto kick/ban)', '複数チャンネル連投検知時の処置（自動BAN/Kickなし）'),
                required: false,
                choices: [
                  choice('delete_only', 'Delete burst messages & alert only', '一括削除＋モデレーター通知のみ'),
                  choice('delete_timeout', 'Delete burst + timeout sender (recommended)', '一括削除＋タイムアウト（推奨）'),
                  choice('delete_role', 'Delete burst + assign punishment role', '一括削除＋処罰ロール付与')
                ]
              },
              {
                type: ROLE,
                name: 'punish_role',
                ...describe('Punishment role to assign when cross_channel_action is delete_role', '処罰ロール付与モードで付与するロール'),
                required: false
              },
              {
                type: BOOLEAN,
                name: 'dangerous_files',
                ...describe('Delete dangerous executable attachments (.exe, .scr, .bat, .dll, .apk, etc.)', '危険な実行ファイル添付（.exe/.scr/.bat等）の自動削除オン／オフ'),
                required: false
              },
              {
                type: BOOLEAN,
                name: 'external_apps',
                ...describe('Block user-installed External App spam bursts and timeout the invoking user', 'ユーザー導入型外部アプリ連投スパム防御のオン／オフ'),
                required: false
              },
              {
                type: BOOLEAN,
                name: 'edit_trap',
                ...describe('Alert moderators on Edit-to-Ban bait edits to older messages (alert only)', '過去メッセージ編集による罠（Edit-to-Ban）検知アラートのオン／オフ'),
                required: false
              },
              {
                type: BOOLEAN,
                name: 'join_raid',
                ...describe('Detect rapid mass-join raid bursts and alert moderators', '短時間の一斉参加（Mass-Join）レイド検知のオン／オフ'),
                required: false
              },
              {
                type: BOOLEAN,
                name: 'join_raid_pause',
                ...describe('Auto-pause invites & DMs for 1h via Discord Incident Actions on join raid', '一斉参加レイド検知時に招待・DMを1時間自動停止する'),
                required: false
              },
              {
                type: BOOLEAN,
                name: 'webhook_guard',
                ...describe('Detect abusive third-party Webhook bursts or @everyone pings', '外部Webhookの乗っ取り・連投スパム監視のオン／オフ'),
                required: false
              },
              {
                type: BOOLEAN,
                name: 'webhook_auto_delete',
                ...describe('Automatically delete abusive third-party webhooks (default False)', '暴走した外部Webhookを自動削除する（既定False）'),
                required: false
              },
              {
                type: BOOLEAN,
                name: 'thread_poll',
                ...describe('Contain rapid Thread, Forum, and Poll creation floods with timeout', 'スレッド・フォーラム・投票の大量作成フラッド防御のオン／オフ'),
                required: false
              },
              {
                type: INTEGER,
                name: 'timeout_sec',
                ...describe('Timeout duration in seconds for shield containment (60-2419200, default 3600)', 'シールド処置時のタイムアウト秒数（60〜2419200、既定 3600=1時間）'),
                min_value: 60,
                max_value: 2419200,
                required: false
              }
            ]
          },
          {
            type: SUB_COMMAND,
            name: 'trustrole',
            ...describe('Configure automatic Trust Role promotion so @everyone media/link perms can be restricted', '信頼ロール自動付与を設定する（@everyoneの画像添付等を安全に制限可能）'),
            options: [
              {
                type: BOOLEAN,
                name: 'enabled',
                ...describe('Enable or disable automatic Trust Role promotion', '信頼ロール自動付与のオン／オフ'),
                required: false
              },
              {
                type: ROLE,
                name: 'role',
                ...describe('Trust Role to auto-assign to established clean members', '条件を満たした安全メンバーへ自動付与する信頼ロール'),
                required: false
              },
              {
                type: INTEGER,
                name: 'min_member_days',
                ...describe('Minimum days since joining this server (0-365, default 3)', 'サーバー参加からの最低経過日数（0〜365、既定 3日）'),
                min_value: 0,
                max_value: 365,
                required: false
              },
              {
                type: INTEGER,
                name: 'min_account_days',
                ...describe('Minimum Discord account age in days (0-3650, default 7)', 'Discordアカウント作成からの最低経過日数（0〜3650、既定 7日）'),
                min_value: 0,
                max_value: 3650,
                required: false
              },
              {
                type: INTEGER,
                name: 'min_messages',
                ...describe('Minimum messages posted in this server (1-10000, default 10)', 'サーバー内での最低発言回数（1〜10000、既定 10回）'),
                min_value: 1,
                max_value: 10000,
                required: false
              }
            ]
          }
        ]
      }
    ]
  },
  {
    name: 'invite',
    ...describe('Links to invite the bot, by what it is for', '用途別の BOT の招待リンク')
  },
  {
    name: 'clearmydata',
    dm_permission: false,
    ...describe('How to have your stored data deleted', '保存されている自分のデータを削除してもらう方法')
  }
]

exports.developerCommands = [{
  name: 'setcmds',
  description: '[OWNER ONLY] register the slash commands',
  options: [{
    type: STRING,
    name: 'scope',
    description: '[OWNER ONLY] where to register them',
    choices: [{
      name: 'Guild',
      value: 'guild'
    }, {
      name: 'Global',
      value: 'global'
    }]
  }]
}, {
  name: 'reloadinteractions',
  description: '[OWNER ONLY] reload interaction handling logic'
}]
