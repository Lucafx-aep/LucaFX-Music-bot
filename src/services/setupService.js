// setupService.js — preview-first server setup that reuses existing channels and roles.

import { randomBytes } from 'node:crypto';
import {
  ChannelType,
  PermissionFlagsBits,
} from 'discord.js';
import { getGuildConfig, setGuildConfig } from './config/guildConfig.js';
import { getWelcomeConfig, saveWelcomeConfig } from '../utils/database.js';
import { DEFAULT_TIMEZONE } from '../config/guild/featureDefaults.js';
import {
  deepMerge,
  getAiConfig,
  getAppealsConfig,
  getAutomodConfig,
  getAutomationConfig,
  getConfiguredIds,
  getGuildTimezone,
  getSetupConfig,
  isAiKeyConfigured,
} from './serverConfigService.js';
import { ensureDefaultAnnouncements, listAnnouncements } from './announcementService.js';
import { seedFaqEntries } from './communityService.js';
import { createEmbed } from '../utils/embeds.js';
import { logger } from '../utils/logger.js';

const PLAN_TTL_MS = 15 * 60 * 1000;
const pendingKey = (guildId) => `guild:${guildId}:setup:pending`;

export function normalizeName(value) {
  return String(value || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '')
    .toLowerCase();
}

const ROLE_SPECS = [
  {
    key: 'adminRole',
    label: 'Administrator role',
    name: 'Admin',
    aliases: ['admin', 'admins', 'administrator', 'administrators', 'serveradmin', 'serveradmins', 'management'],
    color: 0xe74c3c,
    permissions: [
      PermissionFlagsBits.ViewAuditLog,
      PermissionFlagsBits.ManageGuild,
      PermissionFlagsBits.ManageRoles,
      PermissionFlagsBits.ManageChannels,
      PermissionFlagsBits.ManageMessages,
      PermissionFlagsBits.KickMembers,
      PermissionFlagsBits.BanMembers,
      PermissionFlagsBits.ModerateMembers,
      PermissionFlagsBits.ManageNicknames,
      PermissionFlagsBits.ManageThreads,
    ],
    createIfMissing: true,
  },
  {
    key: 'modRole',
    label: 'Moderator role',
    name: 'Moderator',
    aliases: ['moderator', 'moderators', 'mod', 'mods', 'moderationteam'],
    color: 0x3498db,
    permissions: [
      PermissionFlagsBits.ViewAuditLog,
      PermissionFlagsBits.ModerateMembers,
      PermissionFlagsBits.KickMembers,
      PermissionFlagsBits.BanMembers,
      PermissionFlagsBits.ManageMessages,
      PermissionFlagsBits.ManageNicknames,
      PermissionFlagsBits.ManageThreads,
    ],
    createIfMissing: true,
  },
  {
    key: 'autoRole',
    label: 'Default member role',
    name: 'Members',
    aliases: ['members', 'member', 'community', 'memberrole', 'verified', 'newmember'],
    color: 0x95a5a6,
    permissions: [],
    createIfMissing: true,
  },
  {
    key: 'supportRole',
    label: 'Support role',
    name: 'Support Team',
    aliases: ['support', 'supportteam', 'supportstaff', 'helpers', 'helper', 'helpstaff'],
    color: 0x1abc9c,
    permissions: [],
    createIfMissing: false,
  },
];

const CHANNEL_SPECS = [
  {
    key: 'rules',
    label: 'Rules and information channel',
    name: 'rules',
    aliases: ['rules', 'serverrules', 'rulebook', 'guidelines'],
    access: 'readonly',
    topic: 'Server rules and important information.',
    parentAliases: ['information', 'info', 'starthere', 'welcome'],
    starter: 'rules',
  },
  {
    key: 'welcome',
    label: 'Welcome channel',
    name: 'welcome',
    aliases: ['welcome', 'welcomechannel', 'introductions', 'introduceyourself', 'sayhi'],
    access: 'readonly',
    topic: 'Welcome new members! Introduce yourself here.',
    parentAliases: ['information', 'info', 'starthere', 'community'],
    starter: 'welcome',
  },
  {
    key: 'announcement',
    label: 'Announcement channel',
    name: 'announcements',
    aliases: ['announcements', 'announcement', 'announce', 'news', 'updates', 'servernews'],
    access: 'readonly',
    topic: 'Official server announcements and event reminders.',
    parentAliases: ['information', 'info', 'announcements', 'news'],
    starter: null,
  },
  {
    key: 'modLogs',
    label: 'Moderation log channel',
    name: 'mod-logs',
    aliases: ['modlogs', 'moderationlogs', 'modlog', 'auditlogs', 'auditlog', 'serverlogs', 'stafflogs', 'logs'],
    access: 'staff',
    topic: 'Moderation actions, AutoMod alerts and join alerts.',
    parentAliases: ['staff', 'moderation', 'admin', 'staffarea', 'backstage'],
    starter: null,
  },
  {
    key: 'reports',
    label: 'Reports and appeals channel',
    name: 'reports',
    aliases: ['reports', 'reportlogs', 'userreports', 'report', 'appeals', 'appealreviews'],
    access: 'staff',
    topic: 'Private reports and appeal reviews.',
    parentAliases: ['staff', 'moderation', 'admin', 'staffarea', 'backstage'],
    starter: null,
  },
  {
    key: 'suggestions',
    label: 'Suggestions channel',
    name: 'suggestions',
    aliases: ['suggestions', 'suggestion', 'feedback', 'ideas', 'communitysuggestions'],
    access: 'public',
    topic: 'Share ideas with /community suggest and vote on ideas.',
    parentAliases: ['community', 'general', 'feedback'],
    starter: null,
  },
  {
    key: 'support',
    label: 'Support channel',
    name: 'support',
    aliases: ['support', 'help', 'assistance', 'supportchat', 'gethelp', 'supportcenter'],
    access: 'public',
    topic: 'Ask for help from the community and staff team.',
    parentAliases: ['support', 'community', 'help', 'general'],
    starter: null,
  },
];

function botHighestPosition(guild) {
  return guild.members?.me?.roles?.highest?.position ?? 0;
}

function findExistingRole(guild, spec, config = {}) {
  const configuredIds = {
    adminRole: [config.adminRole],
    modRole: [config.modRole],
    autoRole: [config.autoRole],
    supportRole: [config.supportRole],
  };
  for (const id of configuredIds[spec.key] || []) {
    const role = id ? guild.roles.cache.get(id) : null;
    if (role && !role.managed && role.id !== guild.roles.everyone.id) return role;
  }

  const aliases = new Set(spec.aliases.map(normalizeName));
  const candidates = Array.from(guild.roles.cache.values())
    .filter((role) => role && role.id !== guild.roles.everyone.id && !role.managed && aliases.has(normalizeName(role.name)))
    .sort((a, b) => b.position - a.position);
  return candidates[0] || null;
}

function configuredChannelId(config, ids, key) {
  if (key === 'welcome') return config.welcomeChannel || ids.welcome || guildlessWelcomeId(config);
  if (key === 'modLogs') return ids.modLogs;
  if (key === 'reports') return ids.reports;
  if (key === 'announcement') return ids.announcement;
  if (key === 'suggestions') return ids.suggestions;
  if (key === 'support') return ids.support;
  if (key === 'rules') return ids.rules;
  return null;
}

function guildlessWelcomeId(config) {
  return config.__welcomeChannelId || null;
}

function findExistingChannel(guild, spec, config, ids) {
  const configuredId = configuredChannelId(config, ids, spec.key);
  const configured = configuredId ? guild.channels.cache.get(configuredId) : null;
  if (configured?.isTextBased?.() && !configured.isThread?.()) return configured;

  const aliases = new Set(spec.aliases.map(normalizeName));
  const channels = Array.from(guild.channels.cache.values())
    .filter((channel) => channel && channel.isTextBased?.() && !channel.isThread?.() && channel.type !== ChannelType.GuildVoice)
    .sort((a, b) => (a.rawPosition ?? 0) - (b.rawPosition ?? 0));
  return channels.find((channel) => aliases.has(normalizeName(channel.name))) || null;
}

function findParentCategory(guild, parentAliases) {
  const aliases = new Set((parentAliases || []).map(normalizeName));
  return Array.from(guild.channels.cache.values())
    .find((channel) => channel.type === ChannelType.GuildCategory && aliases.has(normalizeName(channel.name))) || null;
}

function channelNeedsPermissions(channel, guild) {
  const me = guild.members?.me;
  const permissions = me ? channel.permissionsFor?.(me) : null;
  if (!permissions) return ['View Channel', 'Send Messages', 'Embed Links'];
  const missing = [];
  if (!permissions.has(PermissionFlagsBits.ViewChannel)) missing.push('View Channel');
  if (!permissions.has(PermissionFlagsBits.SendMessages)) missing.push('Send Messages');
  if (!permissions.has(PermissionFlagsBits.EmbedLinks)) missing.push('Embed Links');
  if (!permissions.has(PermissionFlagsBits.ReadMessageHistory)) missing.push('Read Message History');
  return missing;
}

// Pure plan builder. It never modifies the guild.
export function buildSetupPlan(guild, config = {}, welcomeConfig = {}) {
  const planConfig = { ...config, __welcomeChannelId: welcomeConfig?.channelId || null };
  const ids = getConfiguredIds(config);
  const warnings = [];
  const rolePlans = [];
  const channelPlans = [];
  const botPosition = botHighestPosition(guild);
  const me = guild.members?.me;

  if (!me) {
    warnings.push('I could not read my bot member in this server. Check that the bot is fully connected.');
  } else {
    const required = [
      PermissionFlagsBits.ManageRoles,
      PermissionFlagsBits.ManageChannels,
      PermissionFlagsBits.ManageMessages,
      PermissionFlagsBits.KickMembers,
      PermissionFlagsBits.BanMembers,
      PermissionFlagsBits.ModerateMembers,
    ];
    if (!me.permissions.has(required)) {
      warnings.push('My role is missing one or more setup permissions (Manage Roles, Manage Channels, Manage Messages, Kick, Ban, Moderate Members). Move my role above the roles I must manage.');
    }
  }

  for (const spec of ROLE_SPECS) {
    const existing = findExistingRole(guild, spec, config);
    if (existing) {
      const tooHigh = botPosition > 0 && existing.position >= botPosition;
      if (tooHigh) {
        warnings.push(`My highest role is below **${existing.name}**. Move my bot role above it so I can assign or moderate members with that role.`);
      }
      rolePlans.push({
        key: spec.key,
        label: spec.label,
        action: 'reuse',
        roleId: existing.id,
        roleName: existing.name,
        aliases: spec.aliases,
      });
    } else if (spec.createIfMissing) {
      rolePlans.push({
        key: spec.key,
        label: spec.label,
        action: 'create',
        roleId: null,
        roleName: spec.name,
        aliases: spec.aliases,
      });
    } else {
      rolePlans.push({
        key: spec.key,
        label: spec.label,
        action: 'skip',
        roleId: null,
        roleName: spec.name,
        aliases: spec.aliases,
      });
    }
  }

  for (const spec of CHANNEL_SPECS) {
    const existing = findExistingChannel(guild, spec, planConfig, ids);
    if (existing) {
      const missing = channelNeedsPermissions(existing, guild);
      if (missing.length > 0) {
        warnings.push(`I need ${missing.join(', ')} in <#${existing.id}>. Existing channel permissions are not changed by setup.`);
      }
      channelPlans.push({
        key: spec.key,
        label: spec.label,
        action: 'reuse',
        channelId: existing.id,
        channelName: existing.name,
        aliases: spec.aliases,
        access: spec.access,
      });
    } else {
      const parent = findParentCategory(guild, spec.parentAliases);
      channelPlans.push({
        key: spec.key,
        label: spec.label,
        action: 'create',
        channelId: null,
        channelName: spec.name,
        aliases: spec.aliases,
        access: spec.access,
        topic: spec.topic,
        parentId: parent?.id || null,
        parentName: parent?.name || null,
        starter: spec.starter,
      });
    }
  }

  if (config.setup?.completed) {
    warnings.push('Setup was already completed before. This preview shows the current matches; applying it will update settings without creating duplicates.');
  }

  const timezone = getGuildTimezone(config);
  return {
    guildId: guild.id,
    guildName: guild.name,
    timezone: timezone || DEFAULT_TIMEZONE,
    rolePlans,
    channelPlans,
    warnings,
    summary: {
      rolesToCreate: rolePlans.filter((entry) => entry.action === 'create').map((entry) => entry.roleName),
      rolesToReuse: rolePlans.filter((entry) => entry.action === 'reuse').map((entry) => entry.roleName),
      channelsToCreate: channelPlans.filter((entry) => entry.action === 'create').map((entry) => entry.channelName),
      channelsToReuse: channelPlans.filter((entry) => entry.action === 'reuse').map((entry) => entry.channelName),
    },
  };
}

export async function stageSetupPlan(client, guild, actorId) {
  const config = await getGuildConfig(client, guild.id);
  const welcomeConfig = await getWelcomeConfig(client, guild.id);
  const plan = buildSetupPlan(guild, config, welcomeConfig);
  const now = Date.now();
  const storedPlan = {
    ...plan,
    planId: randomBytes(4).toString('hex'),
    actorId,
    createdAt: now,
    expiresAt: now + PLAN_TTL_MS,
  };
  await client.db.set(pendingKey(guild.id), storedPlan, Math.ceil(PLAN_TTL_MS / 1000));
  return storedPlan;
}

export async function getPendingSetupPlan(client, guildId) {
  const plan = await client.db.get(pendingKey(guildId), null);
  if (!plan) return null;
  if (Number(plan.expiresAt) <= Date.now()) {
    await client.db.delete(pendingKey(guildId)).catch(() => {});
    return null;
  }
  return plan;
}

export async function cancelSetupPlan(client, guildId) {
  await client.db.delete(pendingKey(guildId));
  return true;
}

function buildOverwriteOptions(guild, access, roleIds) {
  const everyoneId = guild.roles.everyone.id;
  const botId = guild.members.me?.id;
  const staffIds = [...new Set([roleIds.adminRole, roleIds.modRole, roleIds.supportRole, botId].filter(Boolean))]
    .filter((id) => id !== everyoneId);

  if (access === 'staff') {
    return [
      {
        id: everyoneId,
        deny: [PermissionFlagsBits.ViewChannel],
      },
      ...staffIds.map((id) => ({
        id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.EmbedLinks,
          PermissionFlagsBits.AttachFiles,
        ],
      })),
    ];
  }

  if (access === 'readonly') {
    const readonlyStaff = [...new Set([roleIds.adminRole, roleIds.modRole, botId].filter(Boolean))]
      .filter((id) => id !== everyoneId);
    return [
      {
        id: everyoneId,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.AddReactions,
        ],
        deny: [
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.CreatePublicThreads,
          PermissionFlagsBits.CreatePrivateThreads,
          PermissionFlagsBits.SendMessagesInThreads,
        ],
      },
      ...readonlyStaff.map((id) => ({
        id,
        allow: [
          PermissionFlagsBits.ViewChannel,
          PermissionFlagsBits.ReadMessageHistory,
          PermissionFlagsBits.SendMessages,
          PermissionFlagsBits.EmbedLinks,
          PermissionFlagsBits.AttachFiles,
        ],
      })),
    ];
  }

  return [
    {
      id: everyoneId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.AddReactions,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
      ],
    },
    ...(botId ? [{
      id: botId,
      allow: [
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
        PermissionFlagsBits.ReadMessageHistory,
        PermissionFlagsBits.EmbedLinks,
        PermissionFlagsBits.AttachFiles,
        PermissionFlagsBits.AddReactions,
        PermissionFlagsBits.ManageMessages,
      ],
    }] : []),
  ];
}

function buildStarterMessage(kind, guild, channelIds) {
  if (kind === 'rules') {
    return {
      embeds: [createEmbed({
        title: `📜 ${guild.name} — Server Rules`,
        description: [
          '**1. Be respectful.** Treat every member with courtesy. No harassment, hate speech, or personal attacks.',
          '**2. Keep it clean.** No spam, flooding, unsolicited advertising, or inappropriate content.',
          '**3. Protect privacy.** Do not share personal information about yourself or others.',
          '**4. Use the right channels.** Keep support questions in the support channel and ideas in suggestions.',
          '**5. Follow Discord rules.** Follow the Discord Terms of Service and Community Guidelines.',
          `**6. Ask for help.** Need help? Visit ${channelIds.support ? `<#${channelIds.support}>` : 'the support channel'}. Appeals can be submitted with \`/community appeal\`.`,
          '',
          'Administrators can edit this message to match the community.',
        ].join('\n'),
        color: 'primary',
      })],
      allowedMentions: { parse: [] },
    };
  }
  if (kind === 'welcome') {
    return {
      embeds: [createEmbed({
        title: `👋 Welcome to ${guild.name}!`,
        description: [
          `Please read ${channelIds.rules ? `<#${channelIds.rules}>` : 'the rules channel'} first.`,
          `Check ${channelIds.announcement ? `<#${channelIds.announcement}>` : 'the announcements channel'} for news and events.`,
          `Introduce yourself below. Need help? Visit ${channelIds.support ? `<#${channelIds.support}>` : 'the support channel'}, or use \`/community faq\`.`,
          'Use `/help` to see every command.',
        ].join('\n'),
        color: 'success',
      })],
      allowedMentions: { parse: [] },
    };
  }
  return null;
}

async function findOrCreateRole(guild, planEntry, roleIds, result) {
  if (planEntry.action === 'skip') return null;
  const spec = ROLE_SPECS.find((entry) => entry.key === planEntry.key);
  const current = guild.roles.cache.get(planEntry.roleId);
  if (planEntry.action === 'reuse' && current) {
    result.reusedRoles.push(current.name);
    return current;
  }

  // A role may have been created after the preview. Re-check by alias to avoid duplicates.
  const aliases = new Set((planEntry.aliases || spec?.aliases || []).map(normalizeName));
  const matched = Array.from(guild.roles.cache.values())
    .find((role) => role.id !== guild.roles.everyone.id && !role.managed && aliases.has(normalizeName(role.name)));
  if (matched) {
    result.reusedRoles.push(matched.name);
    return matched;
  }

  if (!spec) return null;
  try {
    const created = await guild.roles.create({
      name: spec.name,
      color: spec.color,
      permissions: spec.permissions,
      mentionable: false,
      reason: 'Server setup: create missing management role',
    });
    result.createdRoles.push(created.name);
    return created;
  } catch (error) {
    result.failed.push({ type: 'role', name: spec.name, error: error.message });
    logger.warn('Setup could not create role', { guildId: guild.id, role: spec.name, error: error.message });
    return null;
  }
}

async function findOrCreateChannel(guild, planEntry, channelIds, roleIds, result) {
  const spec = CHANNEL_SPECS.find((entry) => entry.key === planEntry.key);
  const current = guild.channels.cache.get(planEntry.channelId);
  if (planEntry.action === 'reuse' && current) {
    result.reusedChannels.push(current.name);
    channelIds[planEntry.key] = current.id;
    return current;
  }

  const aliases = new Set((planEntry.aliases || spec?.aliases || []).map(normalizeName));
  const matched = Array.from(guild.channels.cache.values())
    .find((channel) => channel.isTextBased?.() && !channel.isThread?.() && aliases.has(normalizeName(channel.name)));
  if (matched) {
    result.reusedChannels.push(matched.name);
    channelIds[planEntry.key] = matched.id;
    return matched;
  }

  if (!spec) return null;
  try {
    const parentId = planEntry.parentId && guild.channels.cache.has(planEntry.parentId) ? planEntry.parentId : undefined;
    const created = await guild.channels.create({
      name: spec.name,
      type: ChannelType.GuildText,
      topic: spec.topic,
      parent: parentId,
      permissionOverwrites: buildOverwriteOptions(guild, spec.access, roleIds),
      reason: 'Server setup: create missing functional channel',
    });
    result.createdChannels.push(created.name);
    result.createdChannelKeys.add(planEntry.key);
    channelIds[planEntry.key] = created.id;
    return created;
  } catch (error) {
    result.failed.push({ type: 'channel', name: spec.name, error: error.message });
    logger.warn('Setup could not create channel', { guildId: guild.id, channel: spec.name, error: error.message });
    return null;
  }
}

export async function applySetupPlan(client, guild, planId, actorId = null) {
  const pending = await getPendingSetupPlan(client, guild.id);
  if (!pending) {
    throw new Error('This setup plan has expired or was already used. Run `/setup preview` again.');
  }
  if (String(pending.planId) !== String(planId)) {
    throw new Error('That setup plan ID is not the current plan. Run `/setup preview` again.');
  }

  const result = {
    planId: pending.planId,
    createdRoles: [],
    reusedRoles: [],
    createdChannels: [],
    reusedChannels: [],
    createdChannelKeys: new Set(),
    failed: [],
    warnings: [...(pending.warnings || [])],
    faqAdded: 0,
    announcementsSeeded: false,
  };

  const roleIds = {};
  for (const rolePlan of pending.rolePlans || []) {
    const role = await findOrCreateRole(guild, rolePlan, roleIds, result);
    if (role) roleIds[rolePlan.key] = role.id;
  }

  const channelIds = {};
  for (const channelPlan of pending.channelPlans || []) {
    await findOrCreateChannel(guild, channelPlan, channelIds, roleIds, result);
  }

  for (const key of ['rules', 'welcome', 'announcement', 'modLogs', 'reports', 'suggestions', 'support']) {
    if (!channelIds[key]) {
      result.warnings.push(`No channel is configured for **${key}**. You can set it later with \`/setup settings set\`.`);
    }
  }

  const latest = await getGuildConfig(client, guild.id);
  const latestAppeals = getAppealsConfig(latest);
  const faqSeed = seedFaqEntries(latest.faq, deepMerge(latest, {
    rulesChannelId: channelIds.rules || latest.rulesChannelId || null,
    supportChannelId: channelIds.support || latest.supportChannelId || null,
    announcementChannelId: channelIds.announcement || latest.announcementChannelId || null,
  }), actorId || 'setup');
  result.faqAdded = faqSeed.added;

  const nextConfig = deepMerge(latest, {
    setup: {
      completed: true,
      completedAt: new Date().toISOString(),
      completedBy: actorId,
      lastPlanId: pending.planId,
    },
    timezone: latest.timezone || pending.timezone || DEFAULT_TIMEZONE,
    modRole: roleIds.modRole || latest.modRole || null,
    adminRole: roleIds.adminRole || latest.adminRole || null,
    autoRole: roleIds.autoRole || latest.autoRole || null,
    supportRole: roleIds.supportRole || latest.supportRole || null,
    welcomeChannel: channelIds.welcome || latest.welcomeChannel || null,
    announcementChannelId: channelIds.announcement || latest.announcementChannelId || null,
    suggestionsChannelId: channelIds.suggestions || latest.suggestionsChannelId || null,
    supportChannelId: channelIds.support || latest.supportChannelId || null,
    rulesChannelId: channelIds.rules || latest.rulesChannelId || null,
    reportChannelId: channelIds.reports || latest.reportChannelId || null,
    logging: {
      enabled: Boolean(channelIds.modLogs || latest.logging?.channels?.audit),
      channels: {
        audit: channelIds.modLogs || latest.logging?.channels?.audit || null,
        reports: channelIds.reports || latest.logging?.channels?.reports || null,
      },
    },
    suggestionsEnabled: true,
    autoFaqEnabled: true,
    faq: faqSeed.entries,
    automation: deepMerge(getAutomationConfig(latest), { enabled: true, milestonesEnabled: true }),
    appeals: deepMerge(latestAppeals, {
      enabled: true,
      channelId: latestAppeals.channelId || channelIds.reports || null,
      reviewRoleId: latestAppeals.reviewRoleId || roleIds.modRole || latest.modRole || null,
    }),
  });

  await setGuildConfig(client, guild.id, nextConfig);

  const existingWelcome = await getWelcomeConfig(client, guild.id);
  const autoRoleId = roleIds.autoRole || latest.autoRole || null;
  // Put the default member role first so it is the primary role for new members.
  const welcomeRoleIds = [...new Set([autoRoleId, ...(existingWelcome.roleIds || [])].filter(Boolean))];
  await saveWelcomeConfig(client, guild.id, {
    enabled: Boolean(channelIds.welcome || existingWelcome.channelId),
    channelId: channelIds.welcome || existingWelcome.channelId || null,
    welcomeMessage: existingWelcome.welcomeMessage && existingWelcome.welcomeMessage !== 'Welcome {user} to {server}!'
      ? existingWelcome.welcomeMessage
      : 'Welcome {user} to {server}! Read the rules, check the announcements, and say hello. You are member #{memberCount}.',
    roleIds: welcomeRoleIds,
  }).catch((error) => {
    result.warnings.push(`Welcome settings could not be saved: ${error.message}`);
  });

  if (channelIds.announcement) {
    try {
      const seeded = await ensureDefaultAnnouncements(client, guild, channelIds.announcement);
      result.announcementsSeeded = seeded.seeded;
    } catch (error) {
      result.warnings.push(`Starter announcements could not be created: ${error.message}`);
    }
  }

  for (const kind of ['rules', 'welcome']) {
    if (!result.createdChannelKeys.has(kind) || !channelIds[kind]) continue;
    const channel = guild.channels.cache.get(channelIds[kind]);
    const payload = buildStarterMessage(kind, guild, channelIds);
    if (!channel || !payload) continue;
    try {
      await channel.send(payload);
    } catch (error) {
      result.warnings.push(`Could not post the starter message in #${channel.name}: ${error.message}`);
    }
  }

  await cancelSetupPlan(client, guild.id).catch(() => {});
  delete result.createdChannelKeys;

  logger.info('Server setup applied', {
    guildId: guild.id,
    actorId,
    createdRoles: result.createdRoles,
    createdChannels: result.createdChannels,
    failed: result.failed.length,
  });
  return result;
}

export async function getSetupHealth(client, guild) {
  const config = await getGuildConfig(client, guild.id);
  const ids = getConfiguredIds(config);
  const checks = {};

  for (const [key, id] of Object.entries(ids)) {
    if (['modRole', 'adminRole', 'memberRole', 'supportRole', 'appealRole'].includes(key)) {
      checks[key] = id ? Boolean(guild.roles.cache.get(id)) : false;
    } else {
      checks[key] = id ? Boolean(guild.channels.cache.get(id)) : false;
    }
  }

  const announcements = await listAnnouncements(client, guild.id).catch(() => []);
  const dbStatus = client.db?.getStatus?.() || { isDegraded: true, connectionType: 'unknown' };
  const ai = getAiConfig(config);
  const automod = getAutomodConfig(config);
  const setup = getSetupConfig(config);

  return {
    config,
    setup,
    ids,
    checks,
    dbStatus,
    automod,
    ai,
    aiKeyConfigured: isAiKeyConfigured(),
    announcements: {
      total: announcements.length,
      enabled: announcements.filter((entry) => entry.enabled).length,
      nextRunAt: announcements
        .filter((entry) => entry.enabled && entry.nextRunAt)
        .map((entry) => entry.nextRunAt)
        .sort((a, b) => a - b)[0] || null,
    },
    timezone: getGuildTimezone(config),
    automation: getAutomationConfig(config),
  };
}

function formatChannelLine(guild, key, value) {
  const channel = value ? guild.channels.cache.get(value) : null;
  return `${key}: ${channel ? `<#${channel.id}>` : value ? `missing (${value})` : 'not set'}`;
}

function formatRoleLine(guild, key, value) {
  const role = value ? guild.roles.cache.get(value) : null;
  return `${key}: ${role ? `@${role.name}` : value ? `missing (${value})` : 'not set'}`;
}

export function formatPlanEmbed(plan) {
  const roleLines = plan.rolePlans.map((entry) => {
    const icon = entry.action === 'create' ? '🆕' : entry.action === 'reuse' ? '♻️' : '⏭️';
    const verb = entry.action === 'create' ? 'create' : entry.action === 'reuse' ? 'reuse existing' : 'skip (optional)';
    return `${icon} **${entry.label}:** ${verb} — ${entry.action === 'reuse' ? `<@&${entry.roleId}>` : `\`${entry.roleName}\``}`;
  });
  const channelLines = plan.channelPlans.map((entry) => {
    const icon = entry.action === 'create' ? '🆕' : '♻️';
    const verb = entry.action === 'create' ? 'create' : 'reuse existing';
    return `${icon} **${entry.label}:** ${verb} — ${entry.action === 'reuse' ? `<#${entry.channelId}>` : `\`#${entry.channelName}\``}`;
  });

  const fields = [
    { name: 'Roles', value: roleLines.join('\n').slice(0, 1024), inline: false },
    { name: 'Channels', value: channelLines.join('\n').slice(0, 1024), inline: false },
    {
      name: 'After you confirm',
      value: [
        `• Setup saves these roles and channels, enables welcome messages, moderation logs, appeals, suggestions and AutoMod.`,
        '• Two editable starter announcements are added: daily 09:00 and Friday 16:00.',
        `• Welcome and FAQ use the server timezone **${plan.timezone}**.`,
        '• Existing roles are reused without changing their permissions. No duplicate channel or role is created.',
      ].join('\n'),
      inline: false,
    },
  ];
  if (plan.warnings?.length) {
    fields.push({
      name: 'Warnings',
      value: plan.warnings.map((warning) => `⚠️ ${warning}`).join('\n').slice(0, 1024),
      inline: false,
    });
  }

  return createEmbed({
    title: `Setup preview — ${plan.guildName}`,
    description: `Plan ID: \`${plan.planId}\`\nReview the changes below. Nothing has been changed yet. The plan expires in 15 minutes.`,
    color: plan.warnings?.length ? 'warning' : 'primary',
    fields,
    footer: 'Confirm with the button or run /setup apply plan_id:<id>',
  });
}

export function formatSetupResultEmbed(result) {
  const lines = [];
  if (result.createdRoles.length) lines.push(`🆕 Created roles: ${result.createdRoles.join(', ')}`);
  if (result.reusedRoles.length) lines.push(`♻️ Reused roles: ${result.reusedRoles.join(', ')}`);
  if (result.createdChannels.length) lines.push(`🆕 Created channels: ${result.createdChannels.join(', ')}`);
  if (result.reusedChannels.length) lines.push(`♻️ Reused channels: ${result.reusedChannels.join(', ')}`);
  if (result.faqAdded) lines.push(`❓ FAQ entries added: ${result.faqAdded}`);
  if (result.announcementsSeeded) lines.push('🗓️ Starter announcements added (daily 09:00 and Friday 16:00).');
  if (!lines.length) lines.push('All required roles and channels already existed. Settings were updated.');

  const fields = [{ name: 'Changes', value: lines.join('\n').slice(0, 1024), inline: false }];
  if (result.failed.length) {
    fields.push({
      name: 'Could not create',
      value: result.failed.map((entry) => `• ${entry.type} **${entry.name}**: ${entry.error}`).join('\n').slice(0, 1024),
      inline: false,
    });
  }
  if (result.warnings.length) {
    fields.push({
      name: 'Notes',
      value: result.warnings.map((warning) => `• ${warning}`).join('\n').slice(0, 1024),
      inline: false,
    });
  }

  return createEmbed({
    title: '✅ Server setup saved',
    description: 'Configuration is stored in the database and survives bot restarts. Use `/setup status` to check health.',
    color: result.failed.length ? 'warning' : 'success',
    fields,
  });
}

export function formatSetupHealthEmbed(guild, health) {
  const channel = (id) => (id ? `<#${id}>` : 'not set');
  const role = (id) => (id ? `<@&${id}>` : 'not set');
  const db = health.dbStatus;
  const aiStatus = health.ai.enabled
    ? (health.aiKeyConfigured ? `on (${health.ai.mode}, ${health.ai.model})` : 'on but GEMINI_API_KEY is missing')
    : 'off';
  const automod = health.automod;
  const automodText = automod.enabled
    ? `on • spam ${automod.spam.enabled ? 'on' : 'off'} • mentions ${automod.mentions.enabled ? `>${automod.mentions.limit}` : 'off'} • invites ${automod.invites.allowInvites ? 'allowed' : 'blocked'} • raid ${automod.raid.enabled ? automod.raid.action : 'off'}`
    : 'off';

  return createEmbed({
    title: `⚙️ Bot status — ${guild.name}`,
    color: db.isDegraded ? 'warning' : 'success',
    fields: [
      {
        name: 'Core',
        value: [
          `Setup: ${health.setup.completed ? '✅ completed' : '❌ not completed'}`,
          `Timezone: **${health.timezone}**`,
          `Database: **${db.connectionType || 'unknown'}**${db.isDegraded ? ' (degraded — data resets on restart)' : ' (persistent)'}`,
          `Bot role: ${guild.members.me ? `<@&${guild.members.me.roles.highest.id}>` : 'unknown'}`,
        ].join('\n'),
        inline: false,
      },
      {
        name: 'Roles',
        value: [
          formatRoleLine(guild, 'Admin', health.ids.adminRole),
          formatRoleLine(guild, 'Moderator', health.ids.modRole),
          formatRoleLine(guild, 'Member', health.ids.memberRole),
          formatRoleLine(guild, 'Support', health.ids.supportRole),
        ].join('\n'),
        inline: true,
      },
      {
        name: 'Channels',
        value: [
          formatChannelLine(guild, 'Welcome', health.ids.welcome),
          formatChannelLine(guild, 'Announcements', health.ids.announcement),
          formatChannelLine(guild, 'Mod logs', health.ids.modLogs),
          formatChannelLine(guild, 'Reports/Appeals', health.ids.reports),
          formatChannelLine(guild, 'Suggestions', health.ids.suggestions),
          formatChannelLine(guild, 'Support', health.ids.support),
          formatChannelLine(guild, 'Rules', health.ids.rules),
        ].join('\n').slice(0, 1024),
        inline: true,
      },
      {
        name: 'Features',
        value: [
          `AutoMod: ${automodText}`,
          `Announcements: ${health.announcements.enabled} active / ${health.announcements.total} total${health.announcements.nextRunAt ? ` • next <t:${Math.floor(health.announcements.nextRunAt / 1000)}:R>` : ''}`,
          `Appeals: ${health.config.appeals?.enabled !== false ? 'on' : 'off'} • Suggestions: ${health.config.suggestionsEnabled !== false ? 'on' : 'off'} • Milestones: ${health.automation.milestonesEnabled ? `every ${health.automation.milestoneInterval}` : 'off'}`,
          `AI: ${aiStatus}`,
        ].join('\n').slice(0, 1024),
        inline: false,
      },
    ],
    footer: 'Health checked now',
    timestamp: new Date(),
  });
}
