// featureDefaults.js — defaults for the server-management features.
// Keep defaults free of destructive actions until an administrator confirms setup.

export const DEFAULT_TIMEZONE = process.env.DEFAULT_TIMEZONE || 'Africa/Addis_Ababa';
export const DEFAULT_AI_MODEL = process.env.GEMINI_MODEL || 'gemini-2.5-flash';

export const AUTOMOD_DEFAULTS = Object.freeze({
  enabled: true,
  bannedWords: [],
  exemptChannelIds: [],
  exemptRoleIds: [],
  spam: {
    enabled: true,
    messageLimit: 5,
    windowSeconds: 5,
    duplicateLimit: 3,
  },
  mentions: {
    enabled: true,
    limit: 6,
  },
  invites: {
    enabled: true,
    allowInvites: false,
  },
  links: {
    enabled: true,
    blockShorteners: true,
    blockedDomains: [],
  },
  violations: {
    windowMinutes: 10,
    warnAt: 3,
    timeoutAt: 5,
    timeoutMinutes: 30,
  },
  raid: {
    enabled: true,
    joinLimit: 8,
    windowSeconds: 60,
    action: 'alert',
    lockdownMinutes: 10,
  },
  antiBot: {
    enabled: true,
    action: 'alert',
    allowedBotIds: [],
  },
  suspiciousAccounts: {
    enabled: true,
    minAccountAgeDays: 7,
    action: 'alert',
    timeoutMinutes: 10,
  },
  escalation: {
    timeoutAt: 0,
    kickAt: 0,
    banAt: 0,
    timeoutMinutes: 60,
  },
});

export const AUTOMATION_DEFAULTS = Object.freeze({
  enabled: true,
  milestonesEnabled: true,
  milestoneInterval: 100,
});

export const APPEALS_DEFAULTS = Object.freeze({
  enabled: true,
  channelId: null,
  reviewRoleId: null,
});

export const AI_DEFAULTS = Object.freeze({
  enabled: false,
  mode: 'command',
  channelId: null,
  model: DEFAULT_AI_MODEL,
  cooldownSeconds: 5,
  hourlyLimit: 20,
  behavior: 'friendly',
  maxHistory: 8,
});

export const SETUP_DEFAULTS = Object.freeze({
  completed: false,
  completedAt: null,
  completedBy: null,
  lastPlanId: null,
});

export const SERVER_FEATURE_DEFAULTS = Object.freeze({
  timezone: DEFAULT_TIMEZONE,
  announcementChannelId: null,
  suggestionsChannelId: null,
  supportChannelId: null,
  rulesChannelId: null,
  supportRole: null,
  suggestionsEnabled: true,
  autoFaqEnabled: true,
  faq: [],
  automod: AUTOMOD_DEFAULTS,
  automation: AUTOMATION_DEFAULTS,
  appeals: APPEALS_DEFAULTS,
  ai: AI_DEFAULTS,
  setup: SETUP_DEFAULTS,
});
