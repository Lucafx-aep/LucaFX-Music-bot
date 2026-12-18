// punishmentService.js — configurable warning escalation shared by /warn and AutoMod.

import { ModerationService } from './moderationService.js';
import { getAutomodConfig } from '../serverConfigService.js';
import { logger } from '../../utils/logger.js';

function buildReason(prefix, reason) {
  return `${prefix}: ${reason}`.slice(0, 480);
}

// Escalates a warning count according to automod.escalation thresholds.
// Precedence: ban, kick, timeout. A threshold of 0 disables that punishment.
export async function applyWarningEscalation({ client, guild, member, totalCount, config, reason = 'Warning threshold reached' }) {
  const escalation = getAutomodConfig(config).escalation;
  const botMember = guild.members.me;
  if (!botMember) return { action: null, error: 'Bot member is not available.' };

  return applyThresholdAction({
    client,
    guild,
    member,
    totalCount,
    escalation,
    botMember,
    reason,
    prefix: 'Warning threshold reached',
  });
}

export async function applyThresholdAction({
  client,
  guild,
  member,
  totalCount,
  escalation,
  botMember,
  reason,
  prefix = 'AutoMod threshold reached',
  countField = 'totalCount',
}) {
  if (!member) return { action: null, error: 'Member is not in the server.' };

  try {
    if (escalation.banAt > 0 && totalCount >= escalation.banAt) {
      const result = await ModerationService.banUser({
        guild,
        user: member.user,
        moderator: botMember,
        reason: buildReason(prefix, `${reason} (${countField}: ${totalCount}, ban at ${escalation.banAt})`),
      });
      return { action: 'ban', caseId: result.caseId };
    }

    if (escalation.kickAt > 0 && totalCount >= escalation.kickAt) {
      const result = await ModerationService.kickUser({
        guild,
        member,
        moderator: botMember,
        reason: buildReason(prefix, `${reason} (${countField}: ${totalCount}, kick at ${escalation.kickAt})`),
      });
      return { action: 'kick', caseId: result.caseId };
    }

    if (escalation.timeoutAt > 0 && totalCount >= escalation.timeoutAt) {
      const minutes = Math.max(1, Number(escalation.timeoutMinutes) || 60);
      const result = await ModerationService.timeoutUser({
        guild,
        member,
        moderator: botMember,
        durationMs: minutes * 60_000,
        reason: buildReason(prefix, `${reason} (${countField}: ${totalCount}, timeout at ${escalation.timeoutAt})`),
      });
      return { action: 'timeout', caseId: result.caseId, minutes };
    }
  } catch (error) {
    logger.warn('Automatic punishment could not be applied', {
      guildId: guild.id,
      userId: member.id,
      error: error.message,
    });
    return { action: null, error: error.message };
  }

  return { action: null };
}
