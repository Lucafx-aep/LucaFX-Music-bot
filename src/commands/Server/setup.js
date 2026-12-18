import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { getGuildConfig } from '../../services/config/guildConfig.js';
import {
  SETTING_CHOICES,
  deepMerge,
  getAiConfig,
  getAppealsConfig,
  getAutomodConfig,
  getConfiguredIds,
  getGuildTimezone,
  isAiKeyConfigured,
  memberHasAdminAccess,
  parseIdList,
  setGuildSetting,
  updateFeatureSection,
} from '../../services/serverConfigService.js';
import {
  applySetupPlan,
  formatPlanEmbed,
  formatSetupHealthEmbed,
  formatSetupResultEmbed,
  getPendingSetupPlan,
  getSetupHealth,
  stageSetupPlan,
} from '../../services/setupService.js';
import {
  addAnnouncement,
  describeSchedule,
  listAnnouncements,
  removeAnnouncement,
  sendAnnouncement,
  toggleAnnouncement,
} from '../../services/announcementService.js';
import {
  buildFaqEntry,
  getAppealStore,
  reviewAppeal,
} from '../../services/communityService.js';
import { getFaqEntries } from '../../services/serverConfigService.js';

function buildCommandData() {
  const builder = new SlashCommandBuilder()
    .setName('setup')
    .setDescription('Configure setup, AutoMod, announcements, FAQ, appeals and AI')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild);

  // ---- top-level ----
  builder.addSubcommand((sub) => sub.setName('preview').setDescription('Review server setup changes before applying them'));
  builder.addSubcommand((sub) => sub
    .setName('apply')
    .setDescription('Apply the current setup plan after review')
    .addStringOption((option) => option.setName('plan_id').setDescription('Plan ID from /setup preview (leave empty to preview first)').setRequired(false).setMaxLength(20)));
  builder.addSubcommand((sub) => sub.setName('status').setDescription('Show bot health, channels, roles and enabled features'));

  // ---- settings ----
  builder.addSubcommandGroup((group) => group
    .setName('settings')
    .setDescription('View or update individual server settings')
    .addSubcommand((sub) => sub.setName('view').setDescription('Show current server settings'))
    .addSubcommand((sub) => sub
      .setName('set')
      .setDescription('Update one setting without rerunning setup')
      .addStringOption((option) => option
        .setName('setting')
        .setDescription('Setting to update')
        .setRequired(true)
        .addChoices(...SETTING_CHOICES.map((entry) => ({ name: `${entry.label} (${entry.name})`.slice(0, 100), value: entry.name }))))
      .addStringOption((option) => option
        .setName('value')
        .setDescription('New value: channel/role mention or ID, true/false, timezone, prefix or model')
        .setRequired(true)
        .setMaxLength(120))));

  // ---- automod ----
  const filters = [
    'enabled', 'spam_enabled', 'spam_messages', 'spam_seconds', 'duplicate_limit',
    'mentions_enabled', 'mention_limit', 'invites_enabled', 'allow_invites',
    'links_enabled', 'block_shorteners', 'blocked_domains',
  ];
  const thresholds = [
    'violation_window_minutes', 'auto_warn_at', 'auto_timeout_at', 'auto_timeout_minutes',
    'warn_timeout_at', 'warn_kick_at', 'warn_ban_at', 'warn_timeout_minutes',
  ];
  const joinOptions = [
    'anti_raid_enabled', 'raid_joins', 'raid_seconds', 'raid_action', 'raid_lockdown_minutes',
    'anti_bot_enabled', 'anti_bot_action', 'allowed_bots',
    'suspicious_enabled', 'min_account_age_days', 'suspicious_action', 'suspicious_timeout_minutes',
  ];

  builder.addSubcommandGroup((group) => {
    group
      .setName('automod')
      .setDescription('Configure automatic moderation and join protection')
      .addSubcommand((sub) => sub.setName('view').setDescription('Show current AutoMod settings'));

    group.addSubcommand((sub) => {
      sub.setName('filters').setDescription('Configure spam, mentions, invites and link filters');
      const bools = ['enabled', 'spam_enabled', 'mentions_enabled', 'invites_enabled', 'allow_invites', 'links_enabled', 'block_shorteners'];
      for (const name of bools) sub.addBooleanOption((o) => o.setName(name).setDescription(`Set ${name.replace(/_/g, ' ')}`).setRequired(false));
      sub.addIntegerOption((o) => o.setName('spam_messages').setDescription('Messages allowed in the spam window before action (2-20)').setMinValue(2).setMaxValue(20).setRequired(false));
      sub.addIntegerOption((o) => o.setName('spam_seconds').setDescription('Spam window in seconds (2-60)').setMinValue(2).setMaxValue(60).setRequired(false));
      sub.addIntegerOption((o) => o.setName('duplicate_limit').setDescription('Identical messages before action (2-10)').setMinValue(2).setMaxValue(10).setRequired(false));
      sub.addIntegerOption((o) => o.setName('mention_limit').setDescription('Mentions allowed before action (2-25)').setMinValue(2).setMaxValue(25).setRequired(false));
      sub.addStringOption((o) => o.setName('blocked_domains').setDescription('Comma-separated domains to block, or "none" to clear').setRequired(false).setMaxLength(1000));
      return sub;
    });

    group.addSubcommand((sub) => {
      sub.setName('thresholds').setDescription('Configure violation thresholds and warning punishments (0 disables)');
      for (const name of ['violation_window_minutes', 'auto_warn_at', 'auto_timeout_at', 'auto_timeout_minutes', 'warn_timeout_at', 'warn_kick_at', 'warn_ban_at', 'warn_timeout_minutes']) {
        const max = name === 'violation_window_minutes' ? 1440 : name.includes('minutes') ? 10080 : 20;
        const min = name === 'violation_window_minutes' ? 1 : name.includes('minutes') ? 1 : 0;
        sub.addIntegerOption((o) => o.setName(name).setDescription(`${name.replace(/_/g, ' ')} (${min}-${max})`).setMinValue(min).setMaxValue(max).setRequired(false));
      }
      return sub;
    });

    group.addSubcommand((sub) => {
      sub.setName('join').setDescription('Configure anti-raid, anti-bot and new-account protection');
      for (const name of ['anti_raid_enabled', 'anti_bot_enabled', 'suspicious_enabled']) {
        sub.addBooleanOption((o) => o.setName(name).setDescription(`Set ${name.replace(/_/g, ' ')}`).setRequired(false));
      }
      sub.addIntegerOption((o) => o.setName('raid_joins').setDescription('Joins needed to trigger raid protection (3-100)').setMinValue(3).setMaxValue(100).setRequired(false));
      sub.addIntegerOption((o) => o.setName('raid_seconds').setDescription('Raid detection window in seconds (10-600)').setMinValue(10).setMaxValue(600).setRequired(false));
      sub.addStringOption((o) => o.setName('raid_action').setDescription('What happens when a raid is detected').setRequired(false).addChoices({ name: 'Alert staff only', value: 'alert' }, { name: 'Alert staff and block new joins', value: 'lockdown' }));
      sub.addIntegerOption((o) => o.setName('raid_lockdown_minutes').setDescription('How long join blocking lasts (1-1440)').setMinValue(1).setMaxValue(1440).setRequired(false));
      sub.addStringOption((o) => o.setName('anti_bot_action').setDescription('Action for bots that join').setRequired(false).addChoices({ name: 'Alert staff only', value: 'alert' }, { name: 'Kick bot', value: 'kick' }));
      sub.addStringOption((o) => o.setName('allowed_bots').setDescription('Comma-separated bot user IDs to allow, or "none"').setRequired(false).setMaxLength(1000));
      sub.addStringOption((o) => o.setName('suspicious_action').setDescription('Action for accounts younger than the minimum age').setRequired(false).addChoices({ name: 'Alert staff only', value: 'alert' }, { name: 'Alert staff and time out', value: 'timeout' }));
      sub.addIntegerOption((o) => o.setName('min_account_age_days').setDescription('Minimum account age in days (1-365)').setMinValue(1).setMaxValue(365).setRequired(false));
      sub.addIntegerOption((o) => o.setName('suspicious_timeout_minutes').setDescription('Timeout for young accounts (1-1440)').setMinValue(1).setMaxValue(1440).setRequired(false));
      return sub;
    });

    group.addSubcommand((sub) => sub
      .setName('words')
      .setDescription('Add, remove, clear or list banned words and phrases')
      .addStringOption((o) => o.setName('action').setDescription('Action to perform').setRequired(true).addChoices({ name: 'Add words', value: 'add' }, { name: 'Remove words', value: 'remove' }, { name: 'Clear all', value: 'clear' }, { name: 'List words', value: 'list' }))
      .addStringOption((o) => o.setName('words').setDescription('Comma-separated words or phrases (for add/remove)').setRequired(false).setMaxLength(1000)));

    group.addSubcommand((sub) => sub
      .setName('exempt').setDescription('Exempt channels or roles from AutoMod')
      .addStringOption((o) => o.setName('channels').setDescription('Comma-separated channel IDs/mentions, or "none" to clear').setRequired(false).setMaxLength(1000))
      .addStringOption((o) => o.setName('roles').setDescription('Comma-separated role IDs/mentions, or "none" to clear').setRequired(false).setMaxLength(1000)));

    return group;
  });

  // ---- announcements ----
  builder.addSubcommandGroup((group) => group
    .setName('announcements')
    .setDescription('Manage scheduled announcements and event reminders')
    .addSubcommand((sub) => sub
      .setName('add')
      .setDescription('Schedule a new announcement or one-time event reminder')
      .addStringOption((o) => o.setName('name').setDescription('Short announcement name').setRequired(true).setMaxLength(80))
      .addChannelOption((o) => o.setName('channel').setDescription('Destination text or announcement channel').setRequired(true))
      .addStringOption((o) => o.setName('schedule').setDescription('Schedule type').setRequired(true).addChoices({ name: 'Daily', value: 'daily' }, { name: 'Weekly', value: 'weekly' }, { name: 'Repeating interval', value: 'interval' }, { name: 'Once (event reminder)', value: 'once' }))
      .addStringOption((o) => o.setName('message').setDescription('Message text (markdown supported)').setRequired(true).setMaxLength(1800))
      .addStringOption((o) => o.setName('time').setDescription('Daily/weekly time in HH:MM (24-hour, server timezone)').setRequired(false).setMaxLength(5))
      .addIntegerOption((o) => o.setName('day').setDescription('Weekly day: 0=Sunday, 1=Monday ... 6=Saturday').setMinValue(0).setMaxValue(6).setRequired(false))
      .addIntegerOption((o) => o.setName('interval_minutes').setDescription('Interval in minutes for repeating schedule (15-43200)').setMinValue(15).setMaxValue(43200).setRequired(false))
      .addStringOption((o) => o.setName('run_at').setDescription('One-time date/time in YYYY-MM-DD HH:MM (server timezone)').setRequired(false).setMaxLength(20)))
    .addSubcommand((sub) => sub.setName('list').setDescription('List scheduled announcements and next run times'))
    .addSubcommand((sub) => sub
      .setName('remove')
      .setDescription('Delete a scheduled announcement')
      .addStringOption((o) => o.setName('id').setDescription('Announcement ID from the list').setRequired(true).setMaxLength(20)))
    .addSubcommand((sub) => sub
      .setName('toggle')
      .setDescription('Pause or resume a scheduled announcement')
      .addStringOption((o) => o.setName('id').setDescription('Announcement ID from the list').setRequired(true).setMaxLength(20))
      .addBooleanOption((o) => o.setName('enabled').setDescription('True to enable, false to pause').setRequired(false)))
    .addSubcommand((sub) => sub
      .setName('send')
      .setDescription('Post an announcement now without changing its schedule')
      .addStringOption((o) => o.setName('id').setDescription('Announcement ID from the list').setRequired(true).setMaxLength(20))));

  // ---- FAQ ----
  builder.addSubcommandGroup((group) => group
    .setName('faq')
    .setDescription('Manage frequently asked questions and automatic answers')
    .addSubcommand((sub) => sub
      .setName('add')
      .setDescription('Add an FAQ entry')
      .addStringOption((o) => o.setName('question').setDescription('The question').setRequired(true).setMaxLength(200))
      .addStringOption((o) => o.setName('answer').setDescription('The answer shown to members').setRequired(true).setMaxLength(1500))
      .addStringOption((o) => o.setName('keywords').setDescription('Optional comma-separated trigger words').setRequired(false).setMaxLength(300)))
    .addSubcommand((sub) => sub
      .setName('remove')
      .setDescription('Remove an FAQ entry by its list number')
      .addIntegerOption((o) => o.setName('index').setDescription('Number shown in /setup faq list').setRequired(true).setMinValue(1).setMaxValue(25)))
    .addSubcommand((sub) => sub.setName('list').setDescription('List FAQ entries and trigger words')));

  // ---- appeals ----
  builder.addSubcommandGroup((group) => group
    .setName('appeals')
    .setDescription('Configure and review moderation appeals')
    .addSubcommand((sub) => {
      sub.setName('configure').setDescription('Set the appeals channel and reviewer role');
      sub.addBooleanOption((o) => o.setName('enabled').setDescription('Enable or disable appeals').setRequired(false));
      sub.addChannelOption((o) => o.setName('channel').setDescription('Private channel for appeals').setRequired(false));
      sub.addRoleOption((o) => o.setName('review_role').setDescription('Role to ping for new appeals').setRequired(false));
      return sub;
    })
    .addSubcommand((sub) => sub
      .setName('list')
      .setDescription('List appeals for staff review')
      .addStringOption((o) => o.setName('status').setDescription('Filter by status (default: open)').setRequired(false).addChoices({ name: 'Open', value: 'open' }, { name: 'Accepted', value: 'accepted' }, { name: 'Denied', value: 'denied' }, { name: 'All', value: 'all' })))
    .addSubcommand((sub) => sub
      .setName('review')
      .setDescription('Accept or deny an open appeal')
      .addIntegerOption((o) => o.setName('id').setDescription('Appeal number').setRequired(true).setMinValue(1))
      .addStringOption((o) => o.setName('action').setDescription('Decision').setRequired(true).addChoices({ name: 'Accept', value: 'accept' }, { name: 'Deny', value: 'deny' }))
      .addStringOption((o) => o.setName('note').setDescription('Optional note sent to the member').setRequired(false).setMaxLength(1000))));

  // ---- AI ----
  builder.addSubcommandGroup((group) => group
    .setName('ai')
    .setDescription('Configure the optional Gemini assistant')
    .addSubcommand((sub) => {
      sub.setName('configure').setDescription('Change AI behavior, channel, model and limits');
      sub.addBooleanOption((o) => o.setName('enabled').setDescription('Enable or disable the AI assistant').setRequired(false));
      sub.addStringOption((o) => o.setName('mode').setDescription('How members can use the AI').setRequired(false).addChoices({ name: 'Command only (/ai ask)', value: 'command' }, { name: 'Command + @mention', value: 'mention' }, { name: 'Every message in one channel', value: 'channel' }));
      sub.addChannelOption((o) => o.setName('channel').setDescription('Optional AI channel').setRequired(false));
      sub.addStringOption((o) => o.setName('model').setDescription('Gemini model name (default gemini-2.5-flash)').setRequired(false).setMaxLength(80));
      sub.addIntegerOption((o) => o.setName('cooldown_seconds').setDescription('Seconds between AI requests per member (0-60)').setMinValue(0).setMaxValue(60).setRequired(false));
      sub.addIntegerOption((o) => o.setName('hourly_limit').setDescription('AI requests per member per hour (1-100)').setMinValue(1).setMaxValue(100).setRequired(false));
      sub.addStringOption((o) => o.setName('behavior').setDescription('Answer style').setRequired(false).addChoices({ name: 'Friendly', value: 'friendly' }, { name: 'Concise', value: 'concise' }, { name: 'Formal', value: 'formal' }));
      return sub;
    })
    .addSubcommand((sub) => sub.setName('view').setDescription('Show current AI settings and key status')));

  return builder;
}

function addPreviewButtons(plan) {
  return new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`setup_confirm:${plan.planId}`)
      .setLabel('Confirm and apply')
      .setStyle(ButtonStyle.Success),
    new ButtonBuilder()
      .setCustomId(`setup_cancel:${plan.planId}`)
      .setLabel('Cancel')
      .setStyle(ButtonStyle.Secondary),
  );
}

function channelText(guild, id) {
  if (!id) return 'not set';
  const channel = guild.channels.cache.get(id);
  return channel ? `<#${id}>` : `missing (${id})`;
}

function roleText(guild, id) {
  if (!id) return 'not set';
  const role = guild.roles.cache.get(id);
  return role ? `<@&${id}>` : `missing (${id})`;
}

function buildSettingsEmbed(guild, config) {
  const ids = getConfiguredIds(config);
  const ai = getAiConfig(config);
  const appeals = getAppealsConfig(config);
  return createEmbed({
    title: `⚙️ Server settings — ${guild.name}`,
    color: 'primary',
    fields: [
      {
        name: 'General',
        value: [
          `Timezone: **${getGuildTimezone(config)}**`,
          `Prefix: \`${config.prefix || '!'}\``,
          `Setup completed: ${config.setup?.completed ? 'yes' : 'no'}`,
        ].join('\n'),
        inline: false,
      },
      {
        name: 'Channels',
        value: [
          `Welcome: ${channelText(guild, ids.welcome)}`,
          `Announcements: ${channelText(guild, ids.announcement)}`,
          `Mod logs: ${channelText(guild, ids.modLogs)}`,
          `Reports/Appeals: ${channelText(guild, ids.reports)}`,
          `Suggestions: ${channelText(guild, ids.suggestions)}`,
          `Support: ${channelText(guild, ids.support)}`,
          `Rules: ${channelText(guild, ids.rules)}`,
        ].join('\n'),
        inline: true,
      },
      {
        name: 'Roles',
        value: [
          `Admin: ${roleText(guild, ids.adminRole)}`,
          `Moderator: ${roleText(guild, ids.modRole)}`,
          `Member: ${roleText(guild, ids.memberRole)}`,
          `Support: ${roleText(guild, ids.supportRole)}`,
        ].join('\n'),
        inline: true,
      },
      {
        name: 'Features',
        value: [
          `AutoMod: ${config.automod?.enabled !== false ? 'on' : 'off'}`,
          `Welcome: ${channelText(guild, ids.welcome)}`,
          `Suggestions: ${config.suggestionsEnabled !== false ? 'on' : 'off'} • Auto FAQ: ${config.autoFaqEnabled !== false ? 'on' : 'off'}`,
          `Milestones: ${config.automation?.milestonesEnabled !== false ? `every ${config.automation?.milestoneInterval || 100}` : 'off'}`,
          `Appeals: ${appeals.enabled ? 'on' : 'off'} (${channelText(guild, ids.appealChannel)})`,
          `AI: ${ai.enabled ? `on (${ai.mode}, ${ai.model})` : 'off'} • key ${isAiKeyConfigured() ? 'configured' : 'missing'}`,
        ].join('\n'),
        inline: false,
      },
      {
        name: 'Update a setting',
        value: 'Use `/setup settings set` with a setting name from the list. Use `none` to clear a channel or role.',
        inline: false,
      },
    ],
  });
}

function buildAutomodView(automod) {
  const list = (items) => (items.length ? items.join(', ') : 'none');
  return createEmbed({
    title: '🛡️ AutoMod settings',
    color: automod.enabled ? 'primary' : 'secondary',
    fields: [
      {
        name: 'Status and filters',
        value: [
          `AutoMod: **${automod.enabled ? 'on' : 'off'}**`,
          `Spam: ${automod.spam.enabled ? `on — >${automod.spam.messageLimit} msgs/${automod.spam.windowSeconds}s or ${automod.spam.duplicateLimit} duplicates` : 'off'}`,
          `Mentions: ${automod.mentions.enabled ? `on — more than ${automod.mentions.limit}` : 'off'}`,
          `Invites: ${automod.invites.enabled ? (automod.invites.allowInvites ? 'allowed' : 'blocked') : 'off'}`,
          `Suspicious links: ${automod.links.enabled ? `on — shorteners ${automod.links.blockShorteners ? 'blocked' : 'allowed'}; blocked domains: ${list(automod.links.blockedDomains)}` : 'off'}`,
          `Banned words (${automod.bannedWords.length}): ${list(automod.bannedWords.slice(0, 30))}`,
        ].join('\n').slice(0, 1024),
        inline: false,
      },
      {
        name: 'Violations and punishments',
        value: [
          `Window: **${automod.violations.windowMinutes} min**`,
          `Auto warning at: **${automod.violations.warnAt || 'off'}**`,
          `Auto timeout at: **${automod.violations.timeoutAt || 'off'}**${automod.violations.timeoutAt ? ` (${automod.violations.timeoutMinutes} min)` : ''}`,
          `Warning escalation: timeout at **${automod.escalation.timeoutAt || 'off'}**, kick at **${automod.escalation.kickAt || 'off'}**, ban at **${automod.escalation.banAt || 'off'}**`,
        ].join('\n'),
        inline: true,
      },
      {
        name: 'Join protection',
        value: [
          `Raid: ${automod.raid.enabled ? `on — ${automod.raid.joinLimit} joins/${automod.raid.windowSeconds}s, mode **${automod.raid.action}** (${automod.raid.lockdownMinutes} min)` : 'off'}`,
          `Anti-bot: ${automod.antiBot.enabled ? `on — **${automod.antiBot.action}**; allowed bots: ${list(automod.antiBot.allowedBotIds)}` : 'off'}`,
          `New accounts: ${automod.suspiciousAccounts.enabled ? `on — under ${automod.suspiciousAccounts.minAccountAgeDays} days, **${automod.suspiciousAccounts.action}**${automod.suspiciousAccounts.action === 'timeout' ? ` (${automod.suspiciousAccounts.timeoutMinutes} min)` : ''}` : 'off'}`,
          `Exempt channels: ${list(automod.exemptChannelIds.map((id) => `<#${id}>`))}`,
          `Exempt roles: ${list(automod.exemptRoleIds.map((id) => `<@&${id}>`))}`,
        ].join('\n').slice(0, 1024),
        inline: true,
      },
    ],
    footer: 'Administrators and the configured moderator role are always exempt from AutoMod.',
  });
}

function buildFaqListEmbed(entries) {
  if (entries.length === 0) {
    return createEmbed({ title: '❓ FAQ entries', description: 'No FAQ entries yet. Add one with `/setup faq add`.', color: 'info' });
  }
  return createEmbed({
    title: `❓ FAQ entries (${entries.length})`,
    color: 'primary',
    description: entries
      .map((entry, index) => `**${index + 1}. ${entry.question}**\n${String(entry.answer).slice(0, 260)}${entry.answer.length > 260 ? '…' : ''}\n-# Triggers: ${(Array.isArray(entry.keywords) ? entry.keywords.join(', ') : entry.keywords || 'auto')}`)
      .join('\n\n')
      .slice(0, 4096),
  });
}

function parseDomains(value) {
  if (['none', 'clear', 'null'].includes(String(value).trim().toLowerCase())) return [];
  const domains = String(value).split(',').map((part) => part.trim().toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '')
    .replace(/^\*\./, '')
    .replace(/^www\./, ''))
    .filter(Boolean);
  const unique = [...new Set(domains)];
  if (unique.length > 50) throw new Error('You can block at most 50 domains.');
  for (const domain of unique) {
    if (!/^[a-z0-9.-]+\.[a-z]{2,}$/.test(domain) || domain.includes('..')) {
      throw new Error(`"${domain}" is not a valid domain. Example: badsite.com`);
    }
  }
  return unique;
}

function parseWordList(value) {
  return String(value || '')
    .split(',')
    .map((word) => word.trim().toLowerCase().replace(/\s+/g, ' '))
    .filter(Boolean);
}

function patchHasKeys(patch) {
  return Object.values(patch).some((value) => value !== undefined);
}

export default {
  data: buildCommandData(),
  category: 'server',
  slashOnly: true,

  async execute(interaction, guildConfig, client) {
    const guild = interaction.guild;
    const defer = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
    if (!defer) return;

    try {
      if (!memberHasAdminAccess(interaction.member, guildConfig)) {
        await InteractionHelper.safeEditReply(interaction, {
          embeds: [createEmbed({ title: 'Permission denied', description: 'You need Manage Server or Administrator permission to use `/setup`.', color: 'error' })],
        });
        return;
      }

      const group = interaction.options.getSubcommandGroup(false);
      const sub = interaction.options.getSubcommand(false);
      let embed;
      let components = [];

      if (!group) {
        if (sub === 'preview' || sub === 'apply') {
          const planId = sub === 'apply' ? interaction.options.getString('plan_id') : null;
          if (planId) {
            const pending = await getPendingSetupPlan(client, guild.id);
            if (!pending) throw new Error('That setup plan has expired. Run `/setup preview` to make a new one.');
            if (String(pending.planId) !== planId.trim()) throw new Error('Plan ID not found. Run `/setup preview` to see the current plan ID.');
            const result = await applySetupPlan(client, guild, planId.trim(), interaction.user.id);
            embed = formatSetupResultEmbed(result);
          } else {
            const plan = await stageSetupPlan(client, guild, interaction.user.id);
            embed = formatPlanEmbed(plan);
            components = [addPreviewButtons(plan)];
          }
        } else if (sub === 'status') {
          const health = await getSetupHealth(client, guild);
          embed = formatSetupHealthEmbed(guild, health);
        } else {
          throw new Error('Unknown setup action.');
        }
      } else if (group === 'settings') {
        const current = await getGuildConfig(client, guild.id);
        if (sub === 'view') {
          embed = buildSettingsEmbed(guild, current);
        } else {
          const setting = interaction.options.getString('setting', true);
          const value = interaction.options.getString('value', true);
          const result = await setGuildSetting(client, guild, current, setting, value, interaction.user.id);
          const shown = typeof result.value === 'boolean' ? String(result.value) : (result.value === null ? 'not set' : String(result.value));
          embed = createEmbed({
            title: '✅ Setting updated',
            description: `**${setting}** is now ${result.value === null ? 'not set' : `\`${shown}\``}.\nUse \`/setup settings view\` to see all settings.`,
            color: 'success',
          });
        }
      } else if (group === 'automod') {
        const current = await getGuildConfig(client, guild.id);
        const automod = getAutomodConfig(current);

        if (sub === 'view' || sub === 'list') {
          embed = buildAutomodView(automod);
        } else if (sub === 'filters') {
          const patch = {};
          for (const name of ['enabled', 'spam_enabled', 'mentions_enabled', 'invites_enabled', 'allow_invites', 'links_enabled', 'block_shorteners']) {
            const value = interaction.options.getBoolean(name);
            if (value !== null) patch[name] = value;
          }
          const spamMessages = interaction.options.getInteger('spam_messages');
          if (spamMessages !== null) patch.spam = { ...(patch.spam || {}), messageLimit: spamMessages };
          const spamSeconds = interaction.options.getInteger('spam_seconds');
          if (spamSeconds !== null) patch.spam = { ...(patch.spam || {}), windowSeconds: spamSeconds };
          const duplicateLimit = interaction.options.getInteger('duplicate_limit');
          if (duplicateLimit !== null) patch.spam = { ...(patch.spam || {}), duplicateLimit };
          const mentionLimit = interaction.options.getInteger('mention_limit');
          if (mentionLimit !== null) patch.mentions = { limit: mentionLimit };
          const blockedDomains = interaction.options.getString('blocked_domains');
          if (blockedDomains !== null) patch.links = { ...(patch.links || {}), blockedDomains: parseDomains(blockedDomains) };
          if (!patchHasKeys(patch)) throw new Error('Provide at least one filter option to change.');
          const updated = await updateFeatureSection(client, guild.id, 'automod', patch);
          embed = buildAutomodView(getAutomodConfig(updated));
        } else if (sub === 'thresholds') {
          const violations = {};
          const escalation = {};
          for (const name of ['violation_window_minutes', 'auto_warn_at', 'auto_timeout_at', 'auto_timeout_minutes']) {
            const value = interaction.options.getInteger(name);
            if (value !== null) violations[name] = value;
          }
          for (const name of ['warn_timeout_at', 'warn_kick_at', 'warn_ban_at', 'warn_timeout_minutes']) {
            const value = interaction.options.getInteger(name);
            if (value !== null) escalation[name.replace('warn_', '')] = value;
          }
          const patch = {};
          if (Object.keys(violations).length) patch.violations = violations;
          if (Object.keys(escalation).length) patch.escalation = escalation;
          if (!patchHasKeys(patch)) throw new Error('Provide at least one threshold option to change.');
          const updated = await updateFeatureSection(client, guild.id, 'automod', patch);
          embed = buildAutomodView(getAutomodConfig(updated));
        } else if (sub === 'join') {
          const raid = {};
          const antiBot = {};
          const suspicious = {};
          for (const [name, target] of [['anti_raid_enabled', raid], ['anti_bot_enabled', antiBot], ['suspicious_enabled', suspicious]]) {
            const value = interaction.options.getBoolean(name);
            if (value !== null) target.enabled = value;
          }
          const raidJoins = interaction.options.getInteger('raid_joins');
          if (raidJoins !== null) raid.joinLimit = raidJoins;
          const raidSeconds = interaction.options.getInteger('raid_seconds');
          if (raidSeconds !== null) raid.windowSeconds = raidSeconds;
          const raidAction = interaction.options.getString('raid_action');
          if (raidAction !== null) raid.action = raidAction;
          const raidMinutes = interaction.options.getInteger('raid_lockdown_minutes');
          if (raidMinutes !== null) raid.lockdownMinutes = raidMinutes;
          const antiBotAction = interaction.options.getString('anti_bot_action');
          if (antiBotAction !== null) antiBot.action = antiBotAction;
          const allowedBots = interaction.options.getString('allowed_bots');
          if (allowedBots !== null) antiBot.allowedBotIds = parseIdList(allowedBots);
          const suspiciousAction = interaction.options.getString('suspicious_action');
          if (suspiciousAction !== null) suspicious.action = suspiciousAction;
          const minAge = interaction.options.getInteger('min_account_age_days');
          if (minAge !== null) suspicious.minAccountAgeDays = minAge;
          const suspiciousMinutes = interaction.options.getInteger('suspicious_timeout_minutes');
          if (suspiciousMinutes !== null) suspicious.timeoutMinutes = suspiciousMinutes;
          const patch = {};
          if (Object.keys(raid).length) patch.raid = raid;
          if (Object.keys(antiBot).length) patch.antiBot = antiBot;
          if (Object.keys(suspicious).length) patch.suspiciousAccounts = suspicious;
          if (!patchHasKeys(patch)) throw new Error('Provide at least one join protection option to change.');
          const updated = await updateFeatureSection(client, guild.id, 'automod', patch);
          embed = buildAutomodView(getAutomodConfig(updated));
        } else if (sub === 'words') {
          const action = interaction.options.getString('action', true);
          const rawWords = interaction.options.getString('words');
          const list = [...(automod.bannedWords || [])];
          if (action === 'list') {
            embed = createEmbed({
              title: '🚫 Banned words and phrases',
              description: list.length ? list.map((word) => `• \`${word}\``).join('\n').slice(0, 4096) : 'The banned word list is empty.',
              color: 'primary',
            });
          } else {
            if (action === 'clear') {
              await updateFeatureSection(client, guild.id, 'automod', { bannedWords: [] });
              embed = createEmbed({ title: '✅ Banned word list cleared', color: 'success' });
            } else {
              const incoming = parseWordList(rawWords || '').map((word) => word.slice(0, 60));
              if (incoming.length === 0) throw new Error('Provide words or phrases separated by commas.');
              let next;
              if (action === 'add') {
                next = [...new Set([...list, ...incoming])].slice(0, 100);
              } else {
                const remove = new Set(incoming);
                next = list.filter((word) => !remove.has(word));
              }
              await updateFeatureSection(client, guild.id, 'automod', { bannedWords: next });
              embed = createEmbed({
                title: '✅ Banned word list updated',
                description: action === 'add' ? `Added ${incoming.length} entr${incoming.length === 1 ? 'y' : 'ies'}. Total: ${next.length}.` : `List now has ${next.length} entr${next.length === 1 ? 'y' : 'ies'}.`,
                color: 'success',
              });
            }
          }
        } else if (sub === 'exempt') {
          const channelsRaw = interaction.options.getString('channels');
          const rolesRaw = interaction.options.getString('roles');
          if (channelsRaw === null && rolesRaw === null) throw new Error('Provide channels or roles to exempt (use "none" to clear).');
          const patch = {};
          if (channelsRaw !== null) {
            const ids = parseIdList(channelsRaw);
            for (const id of ids) {
              if (!guild.channels.cache.get(id)) throw new Error(`Channel ID ${id} was not found in this server.`);
            }
            patch.exemptChannelIds = [...new Set(ids)];
          }
          if (rolesRaw !== null) {
            const ids = parseIdList(rolesRaw);
            for (const id of ids) {
              if (!guild.roles.cache.get(id) || id === guild.roles.everyone.id) throw new Error(`Role ID ${id} was not found in this server.`);
            }
            patch.exemptRoleIds = [...new Set(ids)];
          }
          const updated = await updateFeatureSection(client, guild.id, 'automod', patch);
          embed = buildAutomodView(getAutomodConfig(updated));
        } else {
          throw new Error('Unknown AutoMod action.');
        }
      } else if (group === 'announcements') {
        if (sub === 'add') {
          const channel = interaction.options.getChannel('channel', true);
          if (!channel.isTextBased?.() || channel.isThread?.()) throw new Error('Choose a text or announcement channel.');
          const definition = await addAnnouncement(client, guild, {
            name: interaction.options.getString('name', true),
            channelId: channel.id,
            message: interaction.options.getString('message', true),
            schedule: interaction.options.getString('schedule', true),
            time: interaction.options.getString('time'),
            dayOfWeek: interaction.options.getInteger('day'),
            intervalMinutes: interaction.options.getInteger('interval_minutes'),
            runAt: interaction.options.getString('run_at'),
            createdBy: interaction.user.id,
          });
          const timezone = getGuildTimezone(await getGuildConfig(client, guild.id));
          embed = createEmbed({
            title: '✅ Announcement scheduled',
            description: `**${definition.name}**\nID: \`${definition.id}\`\nChannel: <#${definition.channelId}>\nSchedule: ${describeSchedule(definition, timezone)}\nNext run: <t:${Math.floor(definition.nextRunAt / 1000)}:F>`,
            color: 'success',
          });
        } else if (sub === 'list') {
          const definitions = await listAnnouncements(client, guild.id);
          const config = await getGuildConfig(client, guild.id);
          const timezone = getGuildTimezone(config);
          embed = createEmbed({
            title: '🗓️ Scheduled announcements',
            description: definitions.length
              ? definitions.map((entry) => `**${entry.name}** (\`${entry.id}\`) — ${entry.enabled ? 'active' : 'paused'}\n<#${entry.channelId}> • ${describeSchedule(entry, timezone)}${entry.enabled && entry.nextRunAt ? ` • next <t:${Math.floor(entry.nextRunAt / 1000)}:R>` : ''}${entry.lastError ? `\n⚠️ ${String(entry.lastError).slice(0, 160)}` : ''}`).join('\n\n').slice(0, 4096)
              : 'No announcements scheduled. Add one with `/setup announcements add`, or run `/setup` to add starter announcements.',
            color: 'primary',
            footer: `Timezone: ${timezone}`,
          });
        } else if (sub === 'remove') {
          const removed = await removeAnnouncement(client, guild.id, interaction.options.getString('id', true));
          embed = createEmbed({ title: '✅ Announcement removed', description: `Removed **${removed.name}** (\`${removed.id}\`).`, color: 'success' });
        } else if (sub === 'toggle') {
          const enabled = interaction.options.getBoolean('enabled');
          const updated = await toggleAnnouncement(client, guild.id, interaction.options.getString('id', true), enabled);
          embed = createEmbed({ title: '✅ Announcement updated', description: `**${updated.name}** is now ${updated.enabled ? 'active' : 'paused'}.`, color: 'success' });
        } else if (sub === 'send') {
          const id = interaction.options.getString('id', true);
          const definition = (await listAnnouncements(client, guild.id)).find((entry) => entry.id === id);
          if (!definition) throw new Error('Announcement not found. Use `/setup announcements list` to see IDs.');
          const timezone = getGuildTimezone(await getGuildConfig(client, guild.id));
          await sendAnnouncement(client, guild, definition, timezone);
          embed = createEmbed({ title: '✅ Announcement posted', description: `Posted **${definition.name}** in <#${definition.channelId}>. Its schedule was not changed.`, color: 'success' });
        } else {
          throw new Error('Unknown announcement action.');
        }
      } else if (group === 'faq') {
        const current = await getGuildConfig(client, guild.id);
        const entries = getFaqEntries(current);
        if (sub === 'add') {
          if (entries.length >= 25) throw new Error('This server already has 25 FAQ entries. Remove one first.');
          const entry = buildFaqEntry({
            question: interaction.options.getString('question', true),
            answer: interaction.options.getString('answer', true),
            keywords: interaction.options.getString('keywords'),
            createdBy: interaction.user.id,
          });
          await updateFeatureSection(client, guild.id, 'faq', [...entries, entry]);
          embed = createEmbed({
            title: '✅ FAQ entry added',
            description: `**${entry.question}**\nID: \`${entry.id}\`\nTriggers: ${entry.keywords.join(', ')}`,
            color: 'success',
          });
        } else if (sub === 'remove') {
          const index = interaction.options.getInteger('index', true) - 1;
          if (index < 0 || index >= entries.length) throw new Error(`FAQ number must be between 1 and ${Math.max(1, entries.length)}.`);
          const [removed] = entries.splice(index, 1);
          await updateFeatureSection(client, guild.id, 'faq', entries);
          embed = createEmbed({ title: '✅ FAQ entry removed', description: `Removed: **${removed.question}**`, color: 'success' });
        } else {
          embed = buildFaqListEmbed(entries);
        }
      } else if (group === 'appeals') {
        if (sub === 'configure') {
          const current = await getGuildConfig(client, guild.id);
          const patch = {};
          const enabled = interaction.options.getBoolean('enabled');
          if (enabled !== null) patch.enabled = enabled;
          const channel = interaction.options.getChannel('channel');
          if (channel) {
            if (!channel.isTextBased?.() || channel.isThread?.()) throw new Error('Appeals channel must be a text channel.');
            patch.channelId = channel.id;
          }
          const role = interaction.options.getRole('review_role');
          if (role) patch.reviewRoleId = role.id;
          if (!patchHasKeys(patch)) throw new Error('Provide enabled, channel or review_role to change.');
          const updated = await updateFeatureSection(client, guild.id, 'appeals', patch);
          const appeals = getAppealsConfig(updated);
          embed = createEmbed({
            title: '✅ Appeal settings updated',
            description: `Appeals: **${appeals.enabled ? 'enabled' : 'disabled'}**\nChannel: ${channelText(guild, appeals.channelId || getConfiguredIds(updated).reports)}\nReview role: ${roleText(guild, appeals.reviewRoleId)}`,
            color: 'success',
          });
        } else if (sub === 'list') {
          const status = interaction.options.getString('status') || 'open';
          const store = await getAppealStore(client, guild.id);
          const items = store.items.filter((entry) => status === 'all' || entry.status === status).slice(-15).reverse();
          embed = createEmbed({
            title: `📨 Appeals — ${status}`,
            description: items.length
              ? items.map((entry) => `**Appeal #${entry.id}** • Case #${entry.caseId} • ${entry.status}\n<@${entry.userId}> • <t:${Math.floor(Date.parse(entry.createdAt) / 1000)}:R>\n${entry.reason.slice(0, 220)}${entry.reason.length > 220 ? '…' : ''}`).join('\n\n').slice(0, 4096)
              : `No ${status === 'all' ? '' : status} appeals found.`,
            color: 'primary',
            footer: 'Review with /setup appeals review id:<number> action:<accept|deny>',
          });
        } else if (sub === 'review') {
          const result = await reviewAppeal(client, guild, guildConfig, {
            appealId: interaction.options.getInteger('id', true),
            action: interaction.options.getString('action', true),
            note: interaction.options.getString('note'),
            reviewerId: interaction.user.id,
          });
          embed = createEmbed({
            title: `✅ Appeal #${result.appeal.id} ${result.appeal.status}`,
            description: [
              `The decision was saved. The member was ${result.notified ? 'notified by direct message' : 'not notified (DMs closed)'}.`,
              result.appeal.status === 'accepted'
                ? 'Accepting an appeal does not automatically change the punishment. Use `/unban` or `/untimeout` if the punishment should be lifted.'
                : 'The original punishment stays in place.',
            ].join('\n'),
            color: result.appeal.status === 'accepted' ? 'success' : 'warning',
          });
        } else {
          throw new Error('Unknown appeals action.');
        }
      } else if (group === 'ai') {
        const current = await getGuildConfig(client, guild.id);
        const ai = getAiConfig(current);
        if (sub === 'view') {
          embed = createEmbed({
            title: '🤖 AI assistant settings',
            color: ai.enabled ? 'primary' : 'secondary',
            fields: [
              { name: 'Status', value: ai.enabled ? 'Enabled' : 'Disabled', inline: true },
              { name: 'API key', value: isAiKeyConfigured() ? '`GEMINI_API_KEY` is set' : 'Not set (add it in Railway)', inline: true },
              { name: 'Model', value: `\`${ai.model}\``, inline: true },
              { name: 'Mode', value: `\`${ai.mode}\``, inline: true },
              { name: 'Channel', value: channelText(guild, ai.channelId), inline: true },
              { name: 'Limits', value: `${ai.cooldownSeconds}s cooldown • ${ai.hourlyLimit}/hour per member`, inline: true },
              { name: 'Behavior', value: ai.behavior, inline: true },
              { name: 'Privacy', value: 'The AI receives public channel names/topics and public FAQ answers only. Private channels and staff settings are never included. Conversation history is kept for 6 hours and can be cleared with `/ai clear`.', inline: false },
            ],
          });
        } else {
          const patch = {};
          const enabled = interaction.options.getBoolean('enabled');
          if (enabled !== null) patch.enabled = enabled;
          const mode = interaction.options.getString('mode');
          if (mode !== null) patch.mode = mode;
          const channel = interaction.options.getChannel('channel');
          if (channel) {
            if (!channel.isTextBased?.() || channel.isThread?.()) throw new Error('AI channel must be a text channel.');
            patch.channelId = channel.id;
          }
          const model = interaction.options.getString('model');
          if (model !== null) {
            const clean = model.trim().replace(/^models\//, '');
            if (!/^[a-zA-Z0-9._-]{3,80}$/.test(clean)) throw new Error('Model name may contain only letters, numbers, dots, dashes and underscores.');
            patch.model = clean;
          }
          const cooldown = interaction.options.getInteger('cooldown_seconds');
          if (cooldown !== null) patch.cooldownSeconds = cooldown;
          const hourlyLimit = interaction.options.getInteger('hourly_limit');
          if (hourlyLimit !== null) patch.hourlyLimit = hourlyLimit;
          const behavior = interaction.options.getString('behavior');
          if (behavior !== null) patch.behavior = behavior;
          if (!patchHasKeys(patch)) throw new Error('Provide at least one AI option to change.');

          const merged = deepMerge(ai, patch);
          if (merged.enabled && !isAiKeyConfigured()) throw new Error('Add `GEMINI_API_KEY` in Railway before enabling the AI assistant.');
          if (merged.mode === 'channel' && !merged.channelId) throw new Error('Set an AI channel before choosing "Every message in one channel".');

          const updated = await updateFeatureSection(client, guild.id, 'ai', patch);
          const saved = getAiConfig(updated);
          embed = createEmbed({
            title: '✅ AI settings updated',
            description: `AI: **${saved.enabled ? 'enabled' : 'disabled'}** • mode \`${saved.mode}\` • model \`${saved.model}\`\nChannel: ${channelText(guild, saved.channelId)}\nLimits: ${saved.cooldownSeconds}s cooldown, ${saved.hourlyLimit} requests/hour per member.`,
            color: 'success',
          });
        }
      } else {
        throw new Error('Unknown setup group.');
      }

      await InteractionHelper.safeEditReply(interaction, { embeds: [embed], components, allowedMentions: { parse: [] } });
    } catch (error) {
      logger.warn('Setup command failed', { guildId: guild?.id, userId: interaction.user?.id, error: error.message });
      await InteractionHelper.safeEditReply(interaction, {
        embeds: [createEmbed({
          title: 'Setup could not complete',
          description: String(error.message || 'Unexpected error.').slice(0, 1800),
          color: 'error',
        })],
      }).catch(() => {});
    }
  },
};
