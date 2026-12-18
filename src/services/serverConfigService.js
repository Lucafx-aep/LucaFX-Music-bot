// serverConfigService.js — shared access to the custom server-management settings.

import { PermissionFlagsBits } from 'discord.js';
import { getGuildConfig, setGuildConfig } from './config/guildConfig.js';
import {
  AI_DEFAULTS,
  APPEALS_DEFAULTS,
  AUTOMATION_DEFAULTS,
  AUTOMOD_DEFAULTS,
  DEFAULT_TIMEZONE,
  SETUP_DEFAULTS,
} from '../config/guild/featureDefaults.js';
import { assertTimezone } from '../utils/timezone.js';
import { logger } from '../utils/logger.js';
import { saveWelcomeConfig, getWelcomeConfig } from '../utils/database.js';

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function deepMerge(base, patch) {
  const result = { ...(isPlainObject(base) ? base : {}) };
  if (!isPlainObject(patch)) return result;

  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = deepMerge(result[key], value);
    } else if (isPlainObject(value)) {
      result[key] = deepMerge({}, value);
    } else if (Array.isArray(value)) {
      result[key] = [...value];
    } else {
      result[key] = value;
    }
  }
  return result;
}

export function getAutomodConfig(config = {}) {
  return deepMerge(AUTOMOD_DEFAULTS, config.automod);
}

export function getAutomationConfig(config = {}) {
  return deepMerge(AUTOMATION_DEFAULTS, config.automation);
}

export function getAppealsConfig(config = {}) {
  return deepMerge(APPEALS_DEFAULTS, config.appeals);
}

export function getAiConfig(config = {}) {
  return deepMerge(AI_DEFAULTS, config.ai);
}

export function getSetupConfig(config = {}) {
  return deepMerge(SETUP_DEFAULTS, config.setup);
}

export function getFaqEntries(config = {}) {
  return Array.isArray(config.faq)
    ? config.faq.filter((entry) => entry && typeof entry.question === 'string' && typeof entry.answer === 'string')
    : [];
}

export function getGuildTimezone(config = {}) {
  return config.timezone || DEFAULT_TIMEZONE;
}

export function getConfiguredIds(config = {}) {
  const logChannels = config.logging?.channels || {};
  return {
    welcome: config.welcomeChannel || null,
    announcement: config.announcementChannelId || null,
    modLogs: logChannels.audit || config.logChannelId || null,
    reports: config.reportChannelId || logChannels.reports || null,
    suggestions: config.suggestionsChannelId || null,
    support: config.supportChannelId || null,
    rules: config.rulesChannelId || null,
    modRole: config.modRole || null,
    adminRole: config.adminRole || null,
    memberRole: config.autoRole || null,
    supportRole: config.supportRole || null,
    appealChannel: config.appeals?.channelId || config.reportChannelId || logChannels.audit || null,
    appealRole: config.appeals?.reviewRoleId || config.modRole || null,
  };
}

export function memberHasAdminAccess(member, guildConfig = null) {
  if (!member?.permissions) return false;
  if (member.guild?.ownerId === member.id) return true;
  if (member.permissions.has(PermissionFlagsBits.Administrator)) return true;
  if (member.permissions.has(PermissionFlagsBits.ManageGuild)) return true;
  const adminRoleId = guildConfig?.adminRole;
  return Boolean(adminRoleId && member.roles?.cache?.has(adminRoleId));
}

export function isAiKeyConfigured() {
  return Boolean(process.env.GEMINI_API_KEY?.trim());
}

export function parseSnowflake(value) {
  const match = String(value ?? '').trim().match(/^(?:<[@#]&?!?)?(\d{15,25})>?$/);
  return match ? match[1] : null;
}

export function parseBooleanValue(value) {
  const normalized = String(value ?? '').trim().toLowerCase();
  if (['true', 'on', 'yes', '1', 'enable', 'enabled'].includes(normalized)) return true;
  if (['false', 'off', 'no', '0', 'disable', 'disabled'].includes(normalized)) return false;
  return null;
}

export function parseIdList(value) {
  const raw = String(value ?? '').trim();
  if (!raw || ['none', 'null', 'clear'].includes(raw.toLowerCase())) return [];
  return raw
    .split(/[\s,]+/)
    .map((part) => parseSnowflake(part))
    .filter(Boolean);
}

function requireTextChannel(guild, value, label) {
  if (value === null) return null;
  const id = parseSnowflake(value);
  const channel = id ? guild.channels.cache.get(id) : null;
  if (!channel) throw new Error(`${label} not found. Use a channel ID or #mention from this server.`);
  if (!channel.isTextBased?.() || channel.isThread?.()) {
    throw new Error(`${label} must be a text or announcement channel.`);
  }
  return channel;
}

function validateRole(guild, value, label, mustBeAssignable = false) {
  if (value === null) return null;
  const id = parseSnowflake(value);
  const role = id ? guild.roles.cache.get(id) : null;
  if (!role || role.id === guild.roles.everyone.id) {
    throw new Error(`${label} not found. Use a role ID or @mention from this server.`);
  }
  const botHighest = guild.members.me?.roles?.highest;
  if (mustBeAssignable && botHighest && role.position >= botHighest.position) {
    throw new Error(`${label} (${role.name}) must be below the bot's highest role. Move the bot role higher first.`);
  }
  return role;
}

// setting key -> { type, label, apply }
export const SETTING_DEFINITIONS = Object.freeze({
  timezone: { type: 'timezone', label: 'Timezone' },
  prefix: { type: 'prefix', label: 'Command prefix' },
  welcome_channel: { type: 'channel', label: 'Welcome channel' },
  welcome_enabled: { type: 'boolean', label: 'Welcome messages' },
  announcement_channel: { type: 'channel', label: 'Announcement channel' },
  log_channel: { type: 'channel', label: 'Moderation log channel' },
  reports_channel: { type: 'channel', label: 'Reports and appeals channel' },
  suggestions_channel: { type: 'channel', label: 'Suggestions channel' },
  support_channel: { type: 'channel', label: 'Support channel' },
  rules_channel: { type: 'channel', label: 'Rules channel' },
  mod_role: { type: 'role', label: 'Moderator role' },
  admin_role: { type: 'role', label: 'Administrator role' },
  member_role: { type: 'role', label: 'Default member role' },
  support_role: { type: 'role', label: 'Support role' },
  ai_enabled: { type: 'boolean', label: 'AI assistant' },
  ai_channel: { type: 'channel', label: 'AI channel' },
  ai_model: { type: 'model', label: 'AI model' },
  milestones_enabled: { type: 'boolean', label: 'Milestone messages' },
  milestone_interval: { type: 'interval', label: 'Milestone interval (members)' },
  suggestions_enabled: { type: 'boolean', label: 'Suggestions' },
  auto_faq_enabled: { type: 'boolean', label: 'Automatic FAQ replies' },
  appeals_enabled: { type: 'boolean', label: 'Appeals' },
});

export const SETTING_CHOICES = Object.freeze(
  Object.entries(SETTING_DEFINITIONS).map(([name, definition]) => ({ name, ...definition })),
);

function isClearValue(value) {
  return value === null || ['none', 'null', 'clear', 'off-channel'].includes(String(value).trim().toLowerCase());
}

// Update one administrator setting. Accepts mentions, raw IDs, booleans and plain text.
export async function setGuildSetting(client, guild, currentConfig, settingKey, rawValue, actorId = null) {
  const definition = SETTING_DEFINITIONS[settingKey];
  if (!definition) {
    throw new Error(`Unknown setting "${settingKey}".`);
  }

  const next = { ...currentConfig };
  const updatedSections = {};
  let resolvedValue;

  if (definition.type === 'channel') {
    const channel = isClearValue(rawValue) ? null : requireTextChannel(guild, rawValue, definition.label);
    resolvedValue = channel?.id ?? null;

    switch (settingKey) {
      case 'welcome_channel':
        next.welcomeChannel = resolvedValue;
        break;
      case 'announcement_channel':
        next.announcementChannelId = resolvedValue;
        break;
      case 'log_channel':
        next.logging = deepMerge(next.logging || {}, {
          enabled: Boolean(resolvedValue) || Boolean(next.logging?.enabled),
          channels: { audit: resolvedValue },
        });
        break;
      case 'reports_channel':
        next.reportChannelId = resolvedValue;
        next.logging = deepMerge(next.logging || {}, { channels: { reports: resolvedValue } });
        break;
      case 'suggestions_channel':
        next.suggestionsChannelId = resolvedValue;
        break;
      case 'support_channel':
        next.supportChannelId = resolvedValue;
        break;
      case 'rules_channel':
        next.rulesChannelId = resolvedValue;
        break;
      case 'ai_channel': {
        const ai = deepMerge(getAiConfig(next), { channelId: resolvedValue });
        if (ai.mode === 'channel' && !resolvedValue) ai.mode = 'command';
        updatedSections.ai = ai;
        break;
      }
      default:
        break;
    }

    if (settingKey === 'welcome_channel') {
      await saveWelcomeConfig(client, guild.id, { channelId: resolvedValue });
    }
  } else if (definition.type === 'role') {
    const role = isClearValue(rawValue) ? null : validateRole(guild, rawValue, definition.label, settingKey === 'member_role');
    resolvedValue = role?.id ?? null;

    switch (settingKey) {
      case 'mod_role':
        next.modRole = resolvedValue;
        break;
      case 'admin_role':
        next.adminRole = resolvedValue;
        break;
      case 'support_role':
        next.supportRole = resolvedValue;
        break;
      case 'member_role': {
        next.autoRole = resolvedValue;
        const welcome = await getWelcomeConfig(client, guild.id);
        const roleIds = (welcome.roleIds || []).filter((id) => id !== currentConfig.autoRole);
        if (resolvedValue) roleIds.push(resolvedValue);
        await saveWelcomeConfig(client, guild.id, { roleIds: [...new Set(roleIds)] });
        break;
      }
      default:
        break;
    }
  } else if (definition.type === 'boolean') {
    const parsed = parseBooleanValue(rawValue);
    if (parsed === null) throw new Error(`${definition.label} must be true or false.`);
    resolvedValue = parsed;

    switch (settingKey) {
      case 'welcome_enabled': {
        const welcome = await getWelcomeConfig(client, guild.id);
        const channelId = welcome.channelId || next.welcomeChannel;
        if (parsed && !channelId) throw new Error('Set a welcome channel first.');
        await saveWelcomeConfig(client, guild.id, { enabled: parsed, channelId });
        break;
      }
      case 'ai_enabled': {
        if (parsed && !isAiKeyConfigured()) {
          throw new Error('GEMINI_API_KEY is not set on the host. Add it in Railway and restart before enabling AI.');
        }
        updatedSections.ai = deepMerge(getAiConfig(next), { enabled: parsed });
        break;
      }
      case 'milestones_enabled':
        updatedSections.automation = deepMerge(getAutomationConfig(next), { milestonesEnabled: parsed });
        break;
      case 'suggestions_enabled':
        next.suggestionsEnabled = parsed;
        break;
      case 'auto_faq_enabled':
        next.autoFaqEnabled = parsed;
        break;
      case 'appeals_enabled':
        updatedSections.appeals = deepMerge(getAppealsConfig(next), { enabled: parsed });
        break;
      default:
        break;
    }
  } else if (definition.type === 'timezone') {
    try {
      resolvedValue = assertTimezone(String(rawValue || '').trim());
    } catch (error) {
      throw new Error(error.message);
    }
    next.timezone = resolvedValue;
  } else if (definition.type === 'prefix') {
    const prefix = String(rawValue || '').trim();
    if (prefix.length < 1 || prefix.length > 5 || /\s/.test(prefix)) {
      throw new Error('Prefix must be 1 to 5 characters with no spaces.');
    }
    resolvedValue = prefix;
    next.prefix = prefix;
  } else if (definition.type === 'model') {
    const model = String(rawValue || '').trim().replace(/^models\//, '');
    if (!/^[a-zA-Z0-9._-]{3,80}$/.test(model)) {
      throw new Error('AI model names may contain only letters, numbers, dots, dashes and underscores.');
    }
    resolvedValue = model;
    updatedSections.ai = deepMerge(getAiConfig(next), { model });
  } else if (definition.type === 'interval') {
    const interval = Number(rawValue);
    if (!Number.isInteger(interval) || interval < 10 || interval > 100000) {
      throw new Error('Milestone interval must be a whole number from 10 to 100000.');
    }
    resolvedValue = interval;
    updatedSections.automation = deepMerge(getAutomationConfig(next), { milestoneInterval: interval });
  }

  const merged = deepMerge(next, updatedSections);
  const saved = await setGuildConfig(client, guild.id, merged);
  logger.info('Server setting updated', { guildId: guild.id, settingKey, actorId, resolvedValue });
  return { settingKey, value: resolvedValue, config: saved };
}

export async function updateFeatureSection(client, guildId, section, patch) {
  const current = await getGuildConfig(client, guildId);
  const currentSection = isPlainObject(current[section]) ? current[section] : {};
  const updated = deepMerge(current, { [section]: deepMerge(currentSection, patch) });
  return setGuildConfig(client, guildId, updated);
}

export async function loadServerContext(client, guildId) {
  const config = await getGuildConfig(client, guildId);
  return {
    config,
    automod: getAutomodConfig(config),
    automation: getAutomationConfig(config),
    appeals: getAppealsConfig(config),
    ai: getAiConfig(config),
    setup: getSetupConfig(config),
    timezone: getGuildTimezone(config),
  };
}
