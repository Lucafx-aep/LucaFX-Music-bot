// announcementService.js — persistent, timezone-aware scheduled announcements.

import { randomBytes } from 'node:crypto';
import { PermissionFlagsBits } from 'discord.js';
import { getGuildConfig } from './config/guildConfig.js';
import { getAutomationConfig, getGuildTimezone, getConfiguredIds } from './serverConfigService.js';
import { computeNextRun, formatInTimezone, normalizeSchedule, parseLocalDateTime } from '../utils/timezone.js';
import { withSchedulerLock } from '../utils/schedulerLock.js';
import { createEmbed } from '../utils/embeds.js';
import { logger } from '../utils/logger.js';

const STORE_PREFIX = 'guild:';
const STORE_SUFFIX = ':announcements';
const RETRY_DELAY_MS = 5 * 60 * 1000;
const MAX_DEFINITIONS = 25;
const MAX_RETRIES = 3;
const RETRYABLE_CHANNEL_PERMISSIONS = [
  PermissionFlagsBits.ViewChannel,
  PermissionFlagsBits.SendMessages,
  PermissionFlagsBits.EmbedLinks,
];

export function announcementKey(guildId) {
  return `${STORE_PREFIX}${guildId}${STORE_SUFFIX}`;
}

function emptyStore() {
  return { definitions: [], seeded: false };
}

export async function getAnnouncementStore(client, guildId) {
  try {
    const raw = await client.db.get(announcementKey(guildId), null);
    if (!raw || typeof raw !== 'object') return emptyStore();
    return {
      definitions: Array.isArray(raw.definitions) ? raw.definitions : [],
      seeded: Boolean(raw.seeded),
    };
  } catch (error) {
    logger.error('Failed to read announcement store', { guildId, error: error.message });
    return emptyStore();
  }
}

export async function saveAnnouncementStore(client, guildId, store) {
  await client.db.set(announcementKey(guildId), {
    definitions: store.definitions.slice(0, MAX_DEFINITIONS),
    seeded: Boolean(store.seeded),
  });
}

function makeId() {
  return randomBytes(4).toString('hex');
}

function buildDefinition(input, timezone, existing = null) {
  const name = String(input.name || '').trim().slice(0, 80);
  const message = String(input.message || '').trim().slice(0, 1800);
  const channelId = String(input.channelId || '').trim();

  if (name.length < 2) throw new Error('Announcement name must be at least 2 characters.');
  if (message.length < 3) throw new Error('Announcement message must be at least 3 characters.');
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(channelId)) throw new Error('A valid announcement channel is required.');

  let scheduleInput = input.schedule;
  if (typeof scheduleInput === 'string') {
    const type = scheduleInput.toLowerCase();
    if (type === 'once') {
      scheduleInput = {
        type,
        runAt: parseLocalDateTime(input.runAt, timezone),
      };
    } else if (type === 'interval') {
      scheduleInput = { type, intervalMinutes: Number(input.intervalMinutes) };
    } else {
      scheduleInput = { type, time: input.time, dayOfWeek: input.dayOfWeek };
    }
  }

  const normalized = normalizeSchedule(scheduleInput);
  if (normalized.type === 'once' && normalized.runAt <= Date.now()) {
    throw new Error('The one-time announcement date must be in the future.');
  }

  return {
    id: existing?.id || makeId(),
    name,
    channelId,
    message,
    schedule: normalized,
    enabled: input.enabled ?? existing?.enabled ?? true,
    createdAt: existing?.createdAt || new Date().toISOString(),
    createdBy: existing?.createdBy || input.createdBy || null,
    nextRunAt: computeNextRun(normalized, Date.now(), timezone),
    lastRunAt: existing?.lastRunAt || null,
    lastError: null,
    failureCount: 0,
  };
}

export async function listAnnouncements(client, guildId) {
  return (await getAnnouncementStore(client, guildId)).definitions;
}

export async function addAnnouncement(client, guild, input) {
  const config = await getGuildConfig(client, guild.id);
  const timezone = getGuildTimezone(config);
  const store = await getAnnouncementStore(client, guild.id);
  if (store.definitions.length >= MAX_DEFINITIONS) {
    throw new Error(`This server already has the maximum of ${MAX_DEFINITIONS} scheduled announcements.`);
  }
  const definition = buildDefinition(input, timezone, {
    createdBy: input.createdBy || null,
  });
  store.definitions.push(definition);
  await saveAnnouncementStore(client, guild.id, store);
  logger.info('Scheduled announcement added', {
    guildId: guild.id,
    announcementId: definition.id,
    type: definition.schedule.type,
  });
  return definition;
}

export async function removeAnnouncement(client, guildId, id) {
  const store = await getAnnouncementStore(client, guildId);
  const index = store.definitions.findIndex((entry) => entry.id === id);
  if (index === -1) throw new Error('Announcement not found.');
  const [removed] = store.definitions.splice(index, 1);
  await saveAnnouncementStore(client, guildId, store);
  return removed;
}

export async function toggleAnnouncement(client, guildId, id, enabled = null) {
  const store = await getAnnouncementStore(client, guildId);
  const definition = store.definitions.find((entry) => entry.id === id);
  if (!definition) throw new Error('Announcement not found.');
  definition.enabled = enabled === null ? !definition.enabled : Boolean(enabled);
  if (definition.enabled) {
    const config = await getGuildConfig(client, guildId);
    const timezone = getGuildTimezone(config);
    if (definition.schedule.type === 'once' && definition.schedule.runAt <= Date.now()) {
      throw new Error('That one-time announcement is already in the past.');
    }
    definition.nextRunAt = computeNextRun(definition.schedule, Date.now(), timezone);
    definition.failureCount = 0;
    definition.lastError = null;
  }
  await saveAnnouncementStore(client, guildId, store);
  return definition;
}

function canSendAnnouncement(channel, guild) {
  const me = guild.members.me;
  if (!me || !channel?.isTextBased?.()) return false;
  const permissions = channel.permissionsFor(me);
  return Boolean(permissions?.has(RETRYABLE_CHANNEL_PERMISSIONS));
}

export function buildAnnouncementEmbed(definition, timezone) {
  return createEmbed({
    title: definition.name,
    description: definition.message,
    color: 'primary',
    footer: `Scheduled announcement • ${timezone}`,
    timestamp: new Date(),
  });
}

export async function sendAnnouncement(client, guild, definition, timezone) {
  const channel = guild.channels.cache.get(definition.channelId)
    || await guild.channels.fetch(definition.channelId).catch(() => null);
  if (!channel) throw new Error('Announcement channel was not found.');
  if (!canSendAnnouncement(channel, guild)) {
    throw new Error('I need View Channel, Send Messages and Embed Links in the announcement channel.');
  }
  return channel.send({
    embeds: [buildAnnouncementEmbed(definition, timezone)],
    allowedMentions: { parse: [] },
  });
}

function nextAfterFailure(definition, now, timezone) {
  definition.failureCount = (definition.failureCount || 0) + 1;
  if (definition.schedule.type === 'once' && definition.failureCount >= MAX_RETRIES) {
    definition.enabled = false;
    definition.nextRunAt = null;
    return;
  }
  if (definition.failureCount >= MAX_RETRIES) {
    definition.nextRunAt = computeNextRun(definition.schedule, now, timezone);
    definition.failureCount = 0;
    return;
  }
  definition.nextRunAt = now + RETRY_DELAY_MS;
}

async function runTickUnlocked(client) {
  let sent = 0;
  let failed = 0;

  for (const guild of client.guilds.cache.values()) {
    try {
      const config = await getGuildConfig(client, guild.id);
      if (getAutomationConfig(config).enabled === false) continue;
      const timezone = getGuildTimezone(config);
      const store = await getAnnouncementStore(client, guild.id);
      if (store.definitions.length === 0) continue;

      const now = Date.now();
      let changed = false;

      for (const definition of store.definitions) {
        if (!definition.enabled || !definition.nextRunAt || definition.nextRunAt > now) continue;
        changed = true;

        try {
          await sendAnnouncement(client, guild, definition, timezone);
          sent += 1;
          definition.lastRunAt = new Date(now).toISOString();
          definition.lastError = null;
          definition.failureCount = 0;
          if (definition.schedule.type === 'once') {
            definition.enabled = false;
            definition.nextRunAt = null;
          } else {
            definition.nextRunAt = computeNextRun(definition.schedule, now, timezone);
          }
        } catch (error) {
          failed += 1;
          definition.lastError = String(error.message || error).slice(0, 300);
          nextAfterFailure(definition, now, timezone);
          logger.warn('Scheduled announcement failed', {
            guildId: guild.id,
            announcementId: definition.id,
            error: definition.lastError,
            nextRunAt: definition.nextRunAt,
          });
        }

        // Save after each definition so a restart cannot post it twice.
        await saveAnnouncementStore(client, guild.id, store);
      }

      if (changed) {
        logger.info('Announcement tick completed', { guildId: guild.id, sent, failed, timezone: formatInTimezone(now, timezone) });
      }
    } catch (error) {
      logger.error('Announcement tick failed for guild', { guildId: guild.id, error: error.message });
    }
  }

  return { sent, failed };
}

export async function runAnnouncementTick(client) {
  if (!client?.isReady?.()) return { skipped: true, reason: 'client_not_ready', sent: 0, failed: 0 };
  const result = await withSchedulerLock(client, () => runTickUnlocked(client));
  return result || { skipped: true, sent: 0, failed: 0 };
}

// Seed two editable starter announcements once. Re-running setup never duplicates them.
export async function ensureDefaultAnnouncements(client, guild, channelId) {
  const store = await getAnnouncementStore(client, guild.id);
  if (store.seeded) return { seeded: false, definitions: store.definitions };

  const config = await getGuildConfig(client, guild.id);
  const timezone = getGuildTimezone(config);
  const defaults = [
    {
      name: 'Daily community check-in',
      message: 'Good morning! Take a moment to say hello, share what you are working on, and check the latest announcements.',
      schedule: { type: 'daily', time: '09:00' },
    },
    {
      name: 'Weekly community check-in',
      message: 'Happy Friday! Share your wins for this week, ask questions, and help a new member feel welcome.',
      schedule: { type: 'weekly', time: '16:00', dayOfWeek: 5 },
    },
  ];

  for (const input of defaults) {
    try {
      const definition = buildDefinition({ ...input, channelId, createdBy: 'setup' }, timezone);
      store.definitions.push(definition);
    } catch (error) {
      logger.warn('Could not seed starter announcement', { guildId: guild.id, error: error.message });
    }
  }
  store.seeded = true;
  await saveAnnouncementStore(client, guild.id, store);
  return { seeded: true, definitions: store.definitions };
}

export function describeSchedule(definition, timezone) {
  const schedule = definition.schedule;
  if (!schedule) return 'Unknown schedule';
  if (schedule.type === 'daily') return `Every day at ${schedule.time} (${timezone})`;
  if (schedule.type === 'weekly') {
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    return `Every ${days[schedule.dayOfWeek]} at ${schedule.time} (${timezone})`;
  }
  if (schedule.type === 'interval') return `Every ${schedule.intervalMinutes} minutes`;
  if (schedule.type === 'once') return `Once at ${formatInTimezone(schedule.runAt, timezone)} (${timezone})`;
  return 'Unknown schedule';
}

export function nextAnnouncementForChannel(config, channelId) {
  if (!channelId) return null;
  const ids = getConfiguredIds(config);
  return ids.announcement === channelId ? 'announcement' : null;
}
