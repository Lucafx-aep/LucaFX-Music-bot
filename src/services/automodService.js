// automodService.js — automatic moderation for messages and new joins.

import { PermissionFlagsBits } from 'discord.js';
import { getGuildConfig } from './config/guildConfig.js';
import { getAutomodConfig, memberHasAdminAccess } from './serverConfigService.js';
import { applyThresholdAction } from './moderation/punishmentService.js';
import { ModerationService } from './moderation/moderationService.js';
import { WarningService } from './moderation/warningService.js';
import { logEvent, logModerationAction } from '../utils/moderation.js';
import { logger } from '../utils/logger.js';
import { getCommandPrefix } from '../config/bot.js';

const SHORTENER_DOMAINS = new Set([
  'bit.ly', 'tinyurl.com', 't.co', 'goo.gl', 'rb.gy', 'cutt.ly', 'is.gd',
  'shorturl.at', 'rebrand.ly', 'ow.ly', 'buff.ly', 'adf.ly', 'shorte.st',
  'bl.ink', 's.id', 'v.gd', 'clck.ru', 'tiny.cc', 'lnkd.in',
]);

const INVITE_PATTERN = /(?:discord\.gg|discord(?:app)?\.com\/invite|dsc\.gg)\/[a-z0-9-]+/i;
const URL_PATTERN = /(?:https?:\/\/|www\.)[^\s<>()]+|(?:discord\.gg|discord(?:app)?\.com\/invite|dsc\.gg)\/[a-z0-9-]+/gi;
const EVERYONE_PATTERN = /@(everyone|here)\b/i;
const MAX_TRACKED_USERS = 5000;

const messageWindows = new Map();
const joinWindows = new Map();

function pruneMap(map) {
  if (map.size <= MAX_TRACKED_USERS) return;
  const removeCount = map.size - MAX_TRACKED_USERS;
  let removed = 0;
  for (const key of map.keys()) {
    map.delete(key);
    removed += 1;
    if (removed >= removeCount) break;
  }
}

export function normalizeForDetection(text) {
  return String(text || '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .toLowerCase()
    .replace(/[@4]/g, 'a')
    .replace(/0/g, 'o')
    .replace(/[1|]/g, 'i')
    .replace(/3/g, 'e')
    .replace(/5|\$/g, 's')
    .replace(/7/g, 't')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeDomain(domain) {
  return String(domain || '').toLowerCase().replace(/^www\./, '').replace(/\.$/, '');
}

export function extractDomain(url) {
  let value = String(url || '').trim();
  if (!value) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;
  try {
    const parsed = new URL(value);
    return normalizeDomain(parsed.hostname);
  } catch {
    const withoutScheme = value.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    return normalizeDomain(withoutScheme.split(/[/?#]/)[0].split('@').pop().split(':')[0]);
  }
}

function isIpHost(host) {
  return /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(':');
}

function matchesBannedWord(content, word) {
  const normalizedContent = normalizeForDetection(content);
  const normalizedWord = normalizeForDetection(word);
  if (!normalizedWord) return false;
  const escaped = normalizedWord.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9])${escaped.replace(/\s+/g, '\\s+')}(?:$|[^a-z0-9])`, 'i').test(normalizedContent);
}

function findSuspiciousLinks(content, settings) {
  if (!settings.links?.enabled) return [];
  const matches = content.match(URL_PATTERN) || [];
  const blockedDomains = (settings.links.blockedDomains || []).map(normalizeDomain).filter(Boolean);
  const findings = [];

  for (const raw of matches) {
    const host = extractDomain(raw.replace(/[)>.,!?;:'"]+$/g, ''));
    if (!host) continue;
    if (host.includes('xn--')) {
      findings.push({ host, reason: 'punycode domain' });
      continue;
    }
    if (isIpHost(host)) {
      findings.push({ host, reason: 'raw IP address link' });
      continue;
    }
    if (blockedDomains.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
      findings.push({ host, reason: 'blocked domain' });
      continue;
    }
    if (settings.links.blockShorteners && SHORTENER_DOMAINS.has(host)) {
      findings.push({ host, reason: 'link shortener' });
    }
  }

  return findings;
}

// Pure content checks. Exported so they can be unit-tested without Discord.
export function evaluateMessageContent({
  content,
  mentionCount = 0,
  hasEveryoneMention = false,
  settings,
}) {
  const text = String(content || '');

  for (const word of settings.bannedWords || []) {
    if (matchesBannedWord(text, word)) {
      return { type: 'banned_word', reason: 'Use of a banned word or phrase', matched: word };
    }
  }

  if (settings.invites?.enabled && !settings.invites.allowInvites && INVITE_PATTERN.test(text)) {
    return { type: 'invite', reason: 'Posting a Discord invite link' };
  }

  const suspiciousLinks = findSuspiciousLinks(text, settings);
  if (suspiciousLinks.length > 0) {
    return {
      type: 'suspicious_link',
      reason: `Suspicious link (${suspiciousLinks[0].reason}: ${suspiciousLinks[0].host})`,
    };
  }

  if (settings.mentions?.enabled) {
    if (hasEveryoneMention) {
      return { type: 'mass_mention', reason: 'Mentioning @everyone or @here without permission' };
    }
    if (mentionCount > settings.mentions.limit) {
      return {
        type: 'mass_mention',
        reason: `Excessive mentions (${mentionCount} mentions; limit ${settings.mentions.limit})`,
      };
    }
  }

  return null;
}

function resetWindowIfQuiet(window, cutoff) {
  window.timestamps = window.timestamps.filter((timestamp) => timestamp >= cutoff);
  window.contents = window.contents.filter((entry) => entry.timestamp >= cutoff);
}

function checkSpam(message, settings) {
  if (!settings.spam?.enabled) return null;
  const windowMs = Math.max(2, Number(settings.spam.windowSeconds) || 5) * 1000;
  const now = Date.now();
  const cutoff = now - windowMs;
  const key = `${message.guild.id}:${message.author.id}`;
  let window = messageWindows.get(key);
  if (!window) {
    window = { timestamps: [], contents: [] };
    messageWindows.set(key, window);
    pruneMap(messageWindows);
  }
  resetWindowIfQuiet(window, cutoff);
  window.timestamps.push(now);
  const normalizedContent = normalizeForDetection(message.content);
  if (normalizedContent) {
    window.contents.push({ text: normalizedContent, timestamp: now });
  }

  if (window.timestamps.length > Math.max(1, Number(settings.spam.messageLimit) || 5)) {
    return {
      type: 'spam',
      reason: `Message flooding (${window.timestamps.length} messages in ${settings.spam.windowSeconds}s)`,
    };
  }

  const duplicateLimit = Math.max(2, Number(settings.spam.duplicateLimit) || 3);
  const duplicateCount = normalizedContent
    ? window.contents.filter((entry) => entry.text === normalizedContent).length
    : 0;
  if (duplicateCount >= duplicateLimit) {
    return {
      type: 'spam',
      reason: `Repeated duplicate messages (${duplicateCount} times)`,
    };
  }

  return null;
}

function isExempt(member, settings, config = {}) {
  if (!member) return true;
  if (member.id === member.guild.ownerId) return true;
  if (memberHasAdminAccess(member, config)) return true;
  if (config.modRole && member.roles?.cache?.has(config.modRole)) return true;
  const exemptRoles = new Set(settings.exemptRoleIds || []);
  if (exemptRoles.size > 0 && member.roles?.cache?.some((role) => exemptRoles.has(role.id))) {
    return true;
  }
  return false;
}

function violationKey(guildId, userId) {
  return `guild:${guildId}:automod:violations:${userId}`;
}

async function recordViolation(client, guildId, userId, settings) {
  const now = Date.now();
  const windowMs = Math.max(1, Number(settings.violations.windowMinutes) || 10) * 60_000;
  const key = violationKey(guildId, userId);
  const stored = (await client.db.get(key, null)) || {};
  const timestamps = (Array.isArray(stored.timestamps) ? stored.timestamps : []).filter((ts) => ts >= now - windowMs);
  timestamps.push(now);

  const count = timestamps.length;
  const warnAt = Number(settings.violations.warnAt) || 0;
  const timeoutAt = Number(settings.violations.timeoutAt) || 0;
  const warned = count >= warnAt && warnAt > 0 ? Boolean(stored.warned) : false;
  const timedOut = count >= timeoutAt && timeoutAt > 0 ? Boolean(stored.timedOut) : false;

  const shouldWarn = warnAt > 0 && count >= warnAt && !warned;
  const shouldTimeout = timeoutAt > 0 && count >= timeoutAt && !timedOut;

  const state = {
    timestamps,
    warned: warned || shouldWarn,
    timedOut: timedOut || shouldTimeout,
  };
  await client.db.set(key, state, Math.max(3600, Math.ceil(windowMs / 1000) * 2));

  return { count, shouldWarn, shouldTimeout };
}

async function deleteIfPossible(message) {
  try {
    const me = message.guild.members.me;
    const permissions = me ? message.channel.permissionsFor(me) : null;
    if (!permissions?.has(PermissionFlagsBits.ManageMessages)) return false;
    await message.delete();
    return true;
  } catch (error) {
    logger.debug('AutoMod could not delete a message', { messageId: message.id, error: error.message });
    return false;
  }
}

function shouldSkipCommand(message, config) {
  const prefix = config.prefix || getCommandPrefix();
  if (!prefix || !message.content?.startsWith(prefix)) return false;
  return memberHasAdminAccess(message.member, config)
    || Boolean(config.modRole && message.member?.roles?.cache?.has(config.modRole));
}

export async function processAutomodMessage(message, client, preloadedConfig = null) {
  if (!message.guild || !message.member || message.author.bot) return { actionTaken: false };
  if (typeof message.content !== 'string' || message.content.trim().length === 0) return { actionTaken: false };

  try {
    const config = preloadedConfig || await getGuildConfig(client, message.guild.id);
    const settings = getAutomodConfig(config);
    if (!settings.enabled) return { actionTaken: false };
    if (shouldSkipCommand(message, config)) return { actionTaken: false };
    if ((settings.exemptChannelIds || []).includes(message.channel.id)) return { actionTaken: false };
    if (isExempt(message.member, settings, config)) return { actionTaken: false };

    const hasEveryoneMention = EVERYONE_PATTERN.test(message.content)
      && !message.member.permissions.has(PermissionFlagsBits.MentionEveryone);
    const mentionCount = (message.mentions?.users?.size || 0)
      + (message.mentions?.roles?.size || 0)
      + (hasEveryoneMention ? 1 : 0);

    let violation = evaluateMessageContent({
      content: message.content,
      mentionCount,
      hasEveryoneMention,
      settings,
    });
    if (!violation) violation = checkSpam(message, settings);
    if (!violation) return { actionTaken: false };

    const deleted = await deleteIfPossible(message);
    const actorTag = `${client.user.tag} (${client.user.id})`;
    const baseReason = `${violation.reason} (AutoMod: ${violation.type})`;
    const result = {
      actionTaken: true,
      deleted,
      violation: violation.type,
      autoWarned: false,
      autoTimedOut: false,
    };

    await logEvent({
      client,
      guild: message.guild,
      event: {
        action: deleted ? 'Message Deleted (AutoMod)' : 'AutoMod Alert',
        target: `${message.author.tag} (${message.author.id})`,
        executor: actorTag,
        reason: deleted ? baseReason : `${baseReason}. I could not delete the message (missing Manage Messages).`,
        metadata: {
          userId: message.author.id,
          moderatorId: client.user.id,
          channelId: message.channel.id,
          messageId: message.id,
          violation: violation.type,
        },
      },
    });

    const progress = await recordViolation(client, message.guild.id, message.author.id, settings);
    const freshMember = await message.guild.members.fetch(message.author.id).catch(() => message.member);
    result.violationCount = progress.count;

    if (progress.shouldWarn) {
      try {
        const warning = await WarningService.addWarning({
          guildId: message.guild.id,
          userId: message.author.id,
          moderatorId: client.user.id,
          reason: baseReason,
          timestamp: Date.now(),
        });
        result.autoWarned = true;
        await logModerationAction({
          client,
          guild: message.guild,
          event: {
            action: 'User Warned',
            target: `${message.author.tag} (${message.author.id})`,
            executor: actorTag,
            reason: baseReason,
            metadata: {
              userId: message.author.id,
              moderatorId: client.user.id,
              warningId: warning.id,
              warningNumber: warning.totalCount,
              autoMod: true,
              violationCount: progress.count,
            },
          },
        });
      } catch (error) {
        logger.warn('AutoMod could not add a warning', { guildId: message.guild.id, userId: message.author.id, error: error.message });
      }
    }

    if (progress.shouldTimeout) {
      try {
        const minutes = Math.max(1, Number(settings.violations.timeoutMinutes) || 30);
        const botMember = message.guild.members.me;
        await ModerationService.timeoutUser({
          guild: message.guild,
          member: freshMember,
          moderator: botMember,
          durationMs: minutes * 60_000,
          reason: `AutoMod: ${progress.count} violations in ${settings.violations.windowMinutes} minutes. Last: ${violation.reason}`,
        });
        result.autoTimedOut = true;
        result.timeoutMinutes = minutes;
      } catch (error) {
        logger.warn('AutoMod could not time out a member', { guildId: message.guild.id, userId: message.author.id, error: error.message });
      }
    }

    logger.info('AutoMod action', {
      guildId: message.guild.id,
      userId: message.author.id,
      violation: violation.type,
      deleted,
      violationCount: progress.count,
      autoWarned: result.autoWarned,
      autoTimedOut: result.autoTimedOut,
    });
    return result;
  } catch (error) {
    logger.error('AutoMod message processing failed', { guildId: message.guild?.id, error: error.message });
    return { actionTaken: false, error: error.message };
  }
}

async function sendModAlert(client, guild, user, title, reason) {
  await logEvent({
    client,
    guild,
    event: {
      action: 'AutoMod Alert',
      target: `${user.tag} (${user.id})`,
      executor: `${client.user.tag} (${client.user.id})`,
      reason,
      metadata: {
        userId: user.id,
        moderatorId: client.user.id,
        alert: title,
      },
    },
  });
}

export async function handleAutomodMemberJoin(member, client, guildConfig = null) {
  if (!member?.guild) return { kicked: false };
  try {
    const config = guildConfig || await getGuildConfig(client, member.guild.id);
    const settings = getAutomodConfig(config);
    if (!settings.enabled) return { kicked: false };

    const now = Date.now();
    const guild = member.guild;
    const raidKey = `guild:${guild.id}:automod:raid`;
    const raidState = (await client.db.get(raidKey, null)) || null;
    const raidUntil = Number(raidState?.until) || 0;

    // Already in lockdown: remove new joins before they can post.
    if (raidUntil > now && raidState?.action === 'lockdown' && member.kickable) {
      await member.kick('Raid protection is active. Try joining again later.').catch(() => {});
      await sendModAlert(client, guild, member.user, 'Raid lockdown', 'New join removed because raid lockdown is active.');
      return { kicked: true, reason: 'raid_lockdown' };
    }

    // Record the join and detect a raid burst.
    if (settings.raid?.enabled) {
      const key = guild.id;
      const windowMs = Math.max(10, Number(settings.raid.windowSeconds) || 60) * 1000;
      let window = joinWindows.get(key);
      if (!window) {
        window = [];
        joinWindows.set(key, window);
        pruneMap(joinWindows);
      }
      window = window.filter((timestamp) => timestamp >= now - windowMs);
      window.push(now);
      joinWindows.set(key, window);

      const limit = Math.max(3, Number(settings.raid.joinLimit) || 8);
      if (window.length >= limit && raidUntil <= now) {
        const action = settings.raid.action === 'lockdown' ? 'lockdown' : 'alert';
        const until = now + Math.max(1, Number(settings.raid.lockdownMinutes) || 10) * 60_000;
        await client.db.set(raidKey, { until, action, triggeredAt: now, joins: window.length }, Math.ceil((until - now) / 1000) + 60);
        await sendModAlert(
          client,
          guild,
          member.user,
          'Possible raid',
          `Raid protection triggered: ${window.length} joins in ${settings.raid.windowSeconds}s (threshold ${limit}). Mode: ${action}.`,
        );

        if (action === 'lockdown') {
          if (member.kickable) {
            await member.kick('Raid protection triggered. Try joining again later.').catch(() => {});
            return { kicked: true, reason: 'raid_lockdown_started', raid: true };
          }
          logger.warn('Raid lockdown could not remove a new join (role hierarchy)', { guildId: guild.id, userId: member.id });
        }
        return { kicked: false, raid: true };
      }
    }

    if (member.user.bot && settings.antiBot?.enabled) {
      const allowed = new Set(settings.antiBot.allowedBotIds || []);
      if (!allowed.has(member.id)) {
        const kick = settings.antiBot.action === 'kick';
        await sendModAlert(
          client,
          guild,
          member.user,
          'Bot account joined',
          kick ? 'Unapproved bot account removed.' : 'Unapproved bot account joined. Enable kick mode to remove bots automatically.',
        );
        if (kick && member.kickable) {
          await member.kick('Unapproved bot account (anti-bot protection).').catch(() => {});
          return { kicked: true, reason: 'anti_bot' };
        }
        return { kicked: false, botAlert: true };
      }
    }

    if (!member.user.bot && settings.suspiciousAccounts?.enabled) {
      const minDays = Math.max(1, Number(settings.suspiciousAccounts.minAccountAgeDays) || 7);
      const ageDays = (now - member.user.createdTimestamp) / 86_400_000;
      if (ageDays < minDays) {
        const ageText = `${Math.max(0, Math.floor(ageDays))} day(s)`;
        let timedOut = false;
        if (settings.suspiciousAccounts.action === 'timeout') {
          try {
            const minutes = Math.max(1, Number(settings.suspiciousAccounts.timeoutMinutes) || 10);
            await ModerationService.timeoutUser({
              guild,
              member,
              moderator: guild.members.me,
              durationMs: minutes * 60_000,
              reason: `AutoMod: new account (${ageText} old; minimum ${minDays} days)`,
            });
            timedOut = true;
          } catch (error) {
            logger.warn('Could not time out a suspicious new account', { guildId: guild.id, userId: member.id, error: error.message });
          }
        }
        await sendModAlert(
          client,
          guild,
          member.user,
          'New account joined',
          `Account is ${ageText} old (minimum ${minDays} days).${timedOut ? ' Member was timed out.' : ''}`,
        );
        return { kicked: false, suspicious: true, timedOut };
      }
    }

    return { kicked: false };
  } catch (error) {
    logger.error('AutoMod join handling failed', { guildId: member.guild?.id, userId: member.id, error: error.message });
    return { kicked: false, error: error.message };
  }
}

export function resetAutomodMemoryForTests() {
  messageWindows.clear();
  joinWindows.clear();
}
