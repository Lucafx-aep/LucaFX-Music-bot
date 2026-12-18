// communityService.js — FAQ, suggestions, appeals, and member milestones.

import { randomBytes } from 'node:crypto';
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  PermissionFlagsBits,
} from 'discord.js';
import { getGuildConfig } from './config/guildConfig.js';
import {
  getAiConfig,
  getAppealsConfig,
  getAutomationConfig,
  getConfiguredIds,
  getFaqEntries,
  memberHasAdminAccess,
} from './serverConfigService.js';
import { createEmbed } from '../utils/embeds.js';
import { logger } from '../utils/logger.js';
import { getModerationCases } from '../utils/moderation.js';

const MAX_FAQ_ENTRIES = 25;
const MAX_SUGGESTIONS = 300;
const MAX_APPEALS = 500;
const milestoneLocks = new Set();
const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'to', 'of', 'in', 'on', 'for', 'is', 'are', 'do', 'does',
  'how', 'can', 'i', 'we', 'you', 'my', 'our', 'your', 'me', 'please', 'what', 'where', 'when',
  'who', 'why', 'this', 'that', 'it', 'with', 'at', 'be', 'get', 'have', 'has', 'server', 'discord',
]);

function makeId() {
  return randomBytes(4).toString('hex');
}

function sanitizeText(value, maxLength) {
  return String(value || '').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim().slice(0, maxLength);
}

function channelMention(id) {
  return id ? `<#${id}>` : null;
}

function roleMention(id) {
  return id ? `<@&${id}>` : null;
}

function canSendEmbed(channel, guild) {
  const me = guild.members.me;
  const permissions = me ? channel?.permissionsFor?.(me) : null;
  return Boolean(permissions?.has([
    PermissionFlagsBits.ViewChannel,
    PermissionFlagsBits.SendMessages,
    PermissionFlagsBits.EmbedLinks,
  ]));
}

// ---------------------------------------------------------------------------
// FAQ
// ---------------------------------------------------------------------------

export function normalizeFaqText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function tokenizeFaqText(value) {
  return normalizeFaqText(value)
    .split(' ')
    .filter((token) => token.length > 1 && !STOP_WORDS.has(token));
}

export function parseKeywords(value) {
  if (Array.isArray(value)) {
    return value.map((keyword) => normalizeFaqText(keyword)).filter(Boolean).slice(0, 12);
  }
  return String(value || '')
    .split(',')
    .map((keyword) => normalizeFaqText(keyword))
    .filter(Boolean)
    .slice(0, 12);
}

export function getDefaultFaqEntries(config = {}) {
  const ids = getConfiguredIds(config);
  const rulesAnswer = ids.rules
    ? `Please read the server rules in ${channelMention(ids.rules)}. If you are unsure about a rule, ask a moderator.`
    : 'Please read the server rules channel. If you are unsure about a rule, ask a moderator.';
  const supportAnswer = ids.support
    ? `Ask in ${channelMention(ids.support)} or open a support ticket. Include what you need help with and any useful screenshots.`
    : 'Open a support ticket or ask a moderator for help. Include what you need help with.';
  const announcementAnswer = ids.announcement
    ? `Server news and updates are posted in ${channelMention(ids.announcement)}.`
    : 'Server news and updates are posted in the announcements channel.';
  const suggestionAnswer = 'Use `/community suggest` to share your idea. Other members can vote on it and staff can review it.';
  const appealAnswer = 'Use `/community appeal` with your moderation case ID and reason. If you are banned, send the bot a direct message: `appeal <case ID> <your reason>`.';

  return [
    {
      question: 'Where can I find the server rules?',
      answer: rulesAnswer,
      keywords: ['rules', 'server rules', 'rule list', 'guidelines'],
    },
    {
      question: 'How do I get help or support?',
      answer: supportAnswer,
      keywords: ['help', 'support', 'assistance', 'need help', 'stuck'],
    },
    {
      question: 'Where are announcements posted?',
      answer: announcementAnswer,
      keywords: ['announcements', 'updates', 'server news', 'events'],
    },
    {
      question: 'How do I submit a suggestion?',
      answer: suggestionAnswer,
      keywords: ['suggest', 'suggestion', 'feedback', 'idea'],
    },
    {
      question: 'How do I appeal a moderation action?',
      answer: appealAnswer,
      keywords: ['appeal', 'banned', 'unban', 'warning appeal', 'punishment appeal'],
    },
  ];
}

export function seedFaqEntries(existing, config, createdBy = 'setup') {
  const list = Array.isArray(existing) ? [...existing] : [];
  const questions = new Set(list.map((entry) => normalizeFaqText(entry.question)));
  let added = 0;

  for (const entry of getDefaultFaqEntries(config)) {
    if (questions.has(normalizeFaqText(entry.question))) continue;
    if (list.length >= MAX_FAQ_ENTRIES) break;
    list.push({
      id: makeId(),
      question: entry.question,
      answer: entry.answer,
      keywords: entry.keywords,
      createdAt: new Date().toISOString(),
      createdBy,
    });
    questions.add(normalizeFaqText(entry.question));
    added += 1;
  }
  return { entries: list, added };
}

export function buildFaqEntry({ question, answer, keywords, createdBy }) {
  const cleanQuestion = sanitizeText(question, 200);
  const cleanAnswer = sanitizeText(answer, 1500);
  if (cleanQuestion.length < 5) throw new Error('FAQ question must be at least 5 characters.');
  if (cleanAnswer.length < 5) throw new Error('FAQ answer must be at least 5 characters.');

  let parsedKeywords = parseKeywords(keywords);
  if (parsedKeywords.length === 0) {
    parsedKeywords = [...new Set(tokenizeFaqText(cleanQuestion))].slice(0, 8);
  }

  return {
    id: makeId(),
    question: cleanQuestion,
    answer: cleanAnswer,
    keywords: parsedKeywords,
    createdAt: new Date().toISOString(),
    createdBy: createdBy || null,
  };
}

export function findFaqMatch(config, content) {
  const entries = getFaqEntries(config);
  if (entries.length === 0) return null;

  const query = normalizeFaqText(content);
  const queryTokens = new Set(tokenizeFaqText(content));
  if (queryTokens.size === 0) return null;

  let best = null;
  for (const entry of entries) {
    let score = 0;
    const questionNormalized = normalizeFaqText(entry.question);
    if (query === questionNormalized) score += 6;

    const keywords = parseKeywords(entry.keywords);
    for (const keyword of keywords) {
      if (!keyword) continue;
      if (keyword.includes(' ')) {
        if (query.includes(keyword)) score += 4;
      } else if (queryTokens.has(keyword)) {
        score += 2;
      }
    }

    const questionTokens = new Set(tokenizeFaqText(entry.question));
    let overlap = 0;
    for (const token of questionTokens) {
      if (queryTokens.has(token)) overlap += 1;
    }
    if (questionTokens.size > 0) {
      const coverage = overlap / questionTokens.size;
      if (overlap >= 2 && coverage >= 0.6) score += overlap;
    }

    if (score > 0 && (!best || score > best.score)) {
      best = { faq: entry, score };
    }
  }

  return best && best.score >= 2 ? best : null;
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

export function suggestionKey(guildId) {
  return `guild:${guildId}:suggestions`;
}

export async function getSuggestionStore(client, guildId) {
  const raw = await client.db.get(suggestionKey(guildId), null);
  if (!raw || typeof raw !== 'object') return { nextId: 1, items: [] };
  return {
    nextId: Number.isInteger(raw.nextId) && raw.nextId > 0 ? raw.nextId : 1,
    items: Array.isArray(raw.items) ? raw.items : [],
  };
}

export async function saveSuggestionStore(client, guildId, store) {
  store.items = store.items.slice(-MAX_SUGGESTIONS);
  await client.db.set(suggestionKey(guildId), store);
}

export function buildSuggestionMessage(suggestion) {
  const upCount = suggestion.votes?.up?.length || 0;
  const downCount = suggestion.votes?.down?.length || 0;
  const open = suggestion.status === 'open';
  const statusText = open ? 'Open for voting' : suggestion.status === 'accepted' ? 'Accepted by staff' : 'Not accepted';

  const embed = createEmbed({
    title: `Suggestion #${suggestion.id}`,
    description: suggestion.content,
    color: open ? 'primary' : suggestion.status === 'accepted' ? 'success' : 'error',
    fields: [
      { name: 'Status', value: statusText, inline: true },
      { name: 'Submitted by', value: suggestion.anonymous ? 'Anonymous member' : `<@${suggestion.authorId}>`, inline: true },
      { name: 'Votes', value: `👍 ${upCount}  •  👎 ${downCount}`, inline: true },
    ],
    footer: 'Use /community suggest to add your idea',
    timestamp: new Date(suggestion.createdAt),
  });

  const rowOne = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`suggest_up:${suggestion.id}`)
      .setLabel(`Upvote (${upCount})`)
      .setEmoji('👍')
      .setStyle(ButtonStyle.Success)
      .setDisabled(!open),
    new ButtonBuilder()
      .setCustomId(`suggest_down:${suggestion.id}`)
      .setLabel(`Downvote (${downCount})`)
      .setEmoji('👎')
      .setStyle(ButtonStyle.Danger)
      .setDisabled(!open),
  );

  const rowTwo = new ActionRowBuilder().addComponents(
    new ButtonBuilder()
      .setCustomId(`suggest_accept:${suggestion.id}`)
      .setLabel('Staff: Accept')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!open),
    new ButtonBuilder()
      .setCustomId(`suggest_deny:${suggestion.id}`)
      .setLabel('Staff: Decline')
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(!open),
  );

  return { embeds: [embed], components: [rowOne, rowTwo] };
}

export async function createSuggestion(client, guild, config, { authorId, content, anonymous = false }) {
  if (config.suggestionsEnabled === false) throw new Error('Suggestions are disabled on this server.');
  const cleanContent = sanitizeText(content, 1000);
  if (cleanContent.length < 10) throw new Error('Please write at least 10 characters for your suggestion.');

  const channelId = getConfiguredIds(config).suggestions;
  const channel = channelId ? guild.channels.cache.get(channelId) : null;
  if (!channel || !channel.isTextBased?.()) {
    throw new Error('The suggestions channel is not configured. Ask an administrator to run `/setup`.');
  }
  if (!canSendEmbed(channel, guild)) {
    throw new Error('I cannot post in the suggestions channel. I need View Channel, Send Messages and Embed Links.');
  }

  const store = await getSuggestionStore(client, guild.id);
  const suggestion = {
    id: store.nextId,
    authorId,
    content: cleanContent,
    anonymous: Boolean(anonymous),
    status: 'open',
    votes: { up: [], down: [] },
    createdAt: new Date().toISOString(),
    channelId: channel.id,
    messageId: null,
    reviewedBy: null,
    reviewedAt: null,
  };
  store.nextId += 1;

  const message = await channel.send({
    ...buildSuggestionMessage(suggestion),
    allowedMentions: { parse: [] },
  });
  suggestion.messageId = message.id;
  store.items.push(suggestion);
  await saveSuggestionStore(client, guild.id, store);
  return suggestion;
}

// ---------------------------------------------------------------------------
// Appeals
// ---------------------------------------------------------------------------

export function appealKey(guildId) {
  return `guild:${guildId}:appeals`;
}

export async function getAppealStore(client, guildId) {
  const raw = await client.db.get(appealKey(guildId), null);
  if (!raw || typeof raw !== 'object') return { nextId: 1, items: [] };
  return {
    nextId: Number.isInteger(raw.nextId) && raw.nextId > 0 ? raw.nextId : 1,
    items: Array.isArray(raw.items) ? raw.items : [],
  };
}

export async function saveAppealStore(client, guildId, store) {
  store.items = store.items.slice(-MAX_APPEALS);
  await client.db.set(appealKey(guildId), store);
}

function caseTargetUserId(caseData) {
  if (caseData?.targetUserId) return String(caseData.targetUserId);
  const match = /\((\d{15,25})\)\s*$/.exec(String(caseData?.target || ''));
  return match?.[1] || null;
}

export function buildAppealEmbed(appeal, caseData = null) {
  const statusColor = appeal.status === 'accepted' ? 'success' : appeal.status === 'denied' ? 'error' : 'warning';
  const fields = [
    { name: 'Case', value: `#${appeal.caseId}`, inline: true },
    { name: 'Applicant', value: `<@${appeal.userId}> (${appeal.userId})`, inline: true },
    { name: 'Status', value: appeal.status === 'open' ? 'Open — waiting for staff review' : appeal.status === 'accepted' ? 'Accepted' : 'Denied', inline: true },
    { name: 'Appeal reason', value: appeal.reason.slice(0, 1024), inline: false },
  ];
  if (caseData) {
    fields.push({
      name: 'Original action',
      value: `${String(caseData.action || 'Unknown').slice(0, 100)} — ${String(caseData.reason || 'No reason recorded').slice(0, 800)}`,
      inline: false,
    });
  }
  if (appeal.reviewNote) {
    fields.push({ name: 'Staff note', value: appeal.reviewNote.slice(0, 1024), inline: false });
  }
  if (appeal.reviewedBy) {
    fields.push({ name: 'Reviewed by', value: `<@${appeal.reviewedBy}>`, inline: true });
  }

  return createEmbed({
    title: `Appeal #${appeal.id}`,
    description: `Submitted ${appeal.source === 'dm' ? 'by direct message' : 'in the server'}.`,
    color: statusColor,
    fields,
    footer: 'Staff: use /setup appeals review to accept or deny',
    timestamp: new Date(appeal.createdAt),
  });
}

export async function submitAppeal(client, guild, config, { userId, userTag, caseId, reason, source = 'server' }) {
  const appeals = getAppealsConfig(config);
  if (!appeals.enabled) {
    const error = new Error('Appeals are disabled on this server.');
    error.code = 'APPEALS_DISABLED';
    throw error;
  }

  const numericCaseId = Number(caseId);
  if (!Number.isInteger(numericCaseId) || numericCaseId < 1) {
    const error = new Error('Enter a valid moderation case number.');
    error.code = 'CASE_NOT_FOUND';
    throw error;
  }

  const cleanReason = sanitizeText(reason, 1000);
  if (cleanReason.length < 10) {
    const error = new Error('Please write at least 10 characters explaining your appeal.');
    error.code = 'INVALID_REASON';
    throw error;
  }

  const cases = await getModerationCases(guild.id, { limit: 1000 });
  const caseData = cases.find((entry) => Number(entry.caseId) === numericCaseId && caseTargetUserId(entry) === String(userId));
  if (!caseData) {
    const error = new Error('No moderation case with that number was found for your account.');
    error.code = 'CASE_NOT_FOUND';
    throw error;
  }

  const store = await getAppealStore(client, guild.id);
  const existing = store.items.find((entry) => entry.caseId === numericCaseId && entry.userId === String(userId) && entry.status === 'open');
  if (existing) {
    const error = new Error(`You already have an open appeal for case #${numericCaseId} (appeal #${existing.id}).`);
    error.code = 'APPEAL_DUPLICATE';
    throw error;
  }

  const channelId = appeals.channelId || getConfiguredIds(config).reports;
  const channel = channelId ? guild.channels.cache.get(channelId) : null;
  if (!channel || !channel.isTextBased?.()) {
    const error = new Error('The appeals channel is not configured. Please contact a server administrator.');
    error.code = 'CHANNEL_MISSING';
    throw error;
  }
  if (!canSendEmbed(channel, guild)) {
    const error = new Error('The bot cannot post in the appeals channel.');
    error.code = 'CHANNEL_MISSING';
    throw error;
  }

  const appeal = {
    id: store.nextId,
    caseId: numericCaseId,
    userId: String(userId),
    userTag: String(userTag || userId),
    reason: cleanReason,
    source,
    status: 'open',
    createdAt: new Date().toISOString(),
    channelId: channel.id,
    messageId: null,
    reviewedBy: null,
    reviewedAt: null,
    reviewNote: null,
  };
  store.nextId += 1;

  const roleId = appeals.reviewRoleId || null;
  const message = await channel.send({
    content: roleId ? `${roleMention(roleId)} New appeal needs review.` : null,
    embeds: [buildAppealEmbed(appeal, caseData)],
    allowedMentions: { parse: [], roles: roleId ? [roleId] : [] },
  });
  appeal.messageId = message.id;
  store.items.push(appeal);
  await saveAppealStore(client, guild.id, store);

  return {
    appeal,
    caseData,
  };
}

export async function reviewAppeal(client, guild, config, { appealId, action, note = null, reviewerId }) {
  const numericId = Number(appealId);
  if (!Number.isInteger(numericId) || numericId < 1) throw new Error('Invalid appeal number.');
  const decision = String(action || '').toLowerCase();
  if (!['accept', 'deny'].includes(decision)) throw new Error('Action must be accept or deny.');
  const cleanNote = note ? sanitizeText(note, 1000) : null;

  const store = await getAppealStore(client, guild.id);
  const appeal = store.items.find((entry) => entry.id === numericId);
  if (!appeal) throw new Error('Appeal not found.');
  if (appeal.status !== 'open') throw new Error(`Appeal #${numericId} was already ${appeal.status}.`);

  appeal.status = decision === 'accept' ? 'accepted' : 'denied';
  appeal.reviewedBy = reviewerId;
  appeal.reviewedAt = new Date().toISOString();
  appeal.reviewNote = cleanNote;
  await saveAppealStore(client, guild.id, store);

  const cases = await getModerationCases(guild.id, { limit: 1000 });
  const caseData = cases.find((entry) => Number(entry.caseId) === appeal.caseId) || null;

  const channel = guild.channels.cache.get(appeal.channelId);
  if (channel?.isTextBased?.()) {
    const message = await channel.messages.fetch(appeal.messageId).catch(() => null);
    if (message) {
      await message.edit({
        content: null,
        embeds: [buildAppealEmbed(appeal, caseData)],
        components: [],
        allowedMentions: { parse: [] },
      }).catch(() => {});
    }
  }

  let notified = false;
  try {
    const user = await client.users.fetch(appeal.userId);
    if (user) {
      const dmEmbed = createEmbed({
        title: `Appeal #${appeal.id} ${appeal.status === 'accepted' ? 'accepted' : 'denied'}`,
        description: [
          `Server: **${guild.name}**`,
          `Case: **#${appeal.caseId}**`,
          cleanNote ? `Staff note: ${cleanNote}` : null,
          appeal.status === 'accepted'
            ? 'An administrator will apply any needed change to your punishment. If it was a ban, use the server invite again after they confirm.'
            : 'You may submit a new appeal only if you have new information.',
        ].filter(Boolean).join('\n'),
        color: appeal.status === 'accepted' ? 'success' : 'error',
      });
      await user.send({ embeds: [dmEmbed], allowedMentions: { parse: [] } });
      notified = true;
    }
  } catch {
    notified = false;
  }

  return { appeal, notified };
}

export async function handleDirectAppealMessage(message, client) {
  if (message.guild || message.author.bot) return false;
  const match = /^\s*appeal(?:\s+(\d+))?(?:\s+([\s\S]+))?$/i.exec(message.content || '');
  if (!match) return false;

  const caseId = match[1] ? Number(match[1]) : null;
  const reason = (match[2] || '').trim();
  if (!caseId || reason.length < 10) {
    await message.reply('To appeal, send: `appeal <case number> <your reason>` (at least 10 characters).').catch(() => {});
    return true;
  }

  let lastNonCaseError = null;
  for (const guild of client.guilds.cache.values()) {
    try {
      const config = await getGuildConfig(client, guild.id);
      if (!getAppealsConfig(config).enabled) continue;
      const result = await submitAppeal(client, guild, config, {
        userId: message.author.id,
        userTag: message.author.tag,
        caseId,
        reason,
        source: 'dm',
      });
      await message.reply({
        embeds: [createEmbed({
          title: 'Appeal submitted',
          description: `Your appeal **#${result.appeal.id}** for case **#${result.appeal.caseId}** in **${guild.name}** was sent to the staff team. You will get a direct message when it is reviewed.`,
          color: 'success',
        })],
        allowedMentions: { parse: [] },
      }).catch(() => {});
      return true;
    } catch (error) {
      if (error.code === 'CASE_NOT_FOUND' || error.code === 'APPEALS_DISABLED') continue;
      if (error.code === 'APPEAL_DUPLICATE' || error.code === 'INVALID_REASON') {
        await message.reply(error.message).catch(() => {});
        return true;
      }
      lastNonCaseError = error;
    }
  }

  await message.reply(lastNonCaseError?.message || 'I could not find a moderation case with that number for your account.').catch(() => {});
  return true;
}

// ---------------------------------------------------------------------------
// Member milestones
// ---------------------------------------------------------------------------

export async function sendMilestoneMessage(client, guild, member, config) {
  try {
    const automation = getAutomationConfig(config);
    if (!automation.enabled || !automation.milestonesEnabled) return false;
    const interval = Math.max(10, Number(automation.milestoneInterval) || 100);
    const count = guild.memberCount;
    if (!Number.isInteger(count) || count <= 0 || count % interval !== 0) return false;

    const lockKey = `${guild.id}:${count}`;
    if (milestoneLocks.has(lockKey)) return false;
    milestoneLocks.add(lockKey);

    try {
      const key = `guild:${guild.id}:milestone:last`;
      const last = Number(await client.db.get(key, 0)) || 0;
      if (last === count) return false;

      const channelId = getConfiguredIds(config).announcement;
      const channel = channelId ? guild.channels.cache.get(channelId) : null;
      if (!channel?.isTextBased?.() || !canSendEmbed(channel, guild)) return false;

      await channel.send({
        embeds: [createEmbed({
          title: `🎉 ${count} members!`,
          description: `We just reached **${count}** members in **${guild.name}**. Thank you to everyone who makes this community great!`,
          color: 'success',
          thumbnail: member.user.displayAvatarURL?.({ dynamic: true }),
          timestamp: new Date(),
        })],
        allowedMentions: { parse: [] },
      });
      await client.db.set(key, count);
      return true;
    } finally {
      milestoneLocks.delete(lockKey);
    }
  } catch (error) {
    logger.warn('Could not post member milestone', { guildId: guild?.id, error: error.message });
    return false;
  }
}
