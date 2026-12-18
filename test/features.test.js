import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Collection, ChannelType, PermissionFlagsBits } from 'discord.js';

process.env.NODE_ENV = 'test';
process.env.LOG_LEVEL = 'error';
process.env.DISCORD_TOKEN = 'test-token-not-real';
process.env.CLIENT_ID = '123456789012345678';
process.env.DEFAULT_TIMEZONE = 'Africa/Addis_Ababa';

const mods = {};

class FakeCollection extends Map {
  valuesArray() {
    return Array.from(this.values());
  }
}

class FakeStore {
  constructor() {
    this.data = new Map();
  }
  async get(key, fallback = null) {
    return this.data.has(key) ? this.data.get(key) : fallback;
  }
  async set(key, value) {
    this.data.set(key, value);
    return true;
  }
  async delete(key) {
    this.data.delete(key);
    return true;
  }
  async list(prefix) {
    return [...this.data.keys()].filter((key) => key.startsWith(prefix));
  }
}

before(async () => {
  mods.timezone = await import('../src/utils/timezone.js');
  mods.defaults = await import('../src/config/guild/featureDefaults.js');
  mods.automod = await import('../src/services/automodService.js');
  mods.community = await import('../src/services/communityService.js');
  mods.ai = await import('../src/services/aiService.js');
  mods.serverConfig = await import('../src/services/serverConfigService.js');
  mods.setup = await import('../src/services/setupService.js');
  mods.configBot = await import('../src/config/bot.js');
  mods.loader = await import('../src/handlers/loaders/commandLoader.js');
  mods.interactionLoader = await import('../src/handlers/loaders/interactions.js');
  mods.announcements = await import('../src/services/announcementService.js');
  mods.guildConfig = await import('../src/services/config/guildConfig.js');
});

after(() => {
  mods.ai?.resetAiRateLimitsForTests?.();
  mods.automod?.resetAutomodMemoryForTests?.();
});

test('timezone: daily, weekly, interval and once schedules', () => {
  const { computeNextRun, parseLocalDateTime } = mods.timezone;
  const tz = 'Africa/Addis_Ababa';

  const daily1 = computeNextRun({ type: 'daily', time: '09:00' }, Date.parse('2026-01-01T05:00:00Z'), tz);
  assert.equal(new Date(daily1).toISOString(), '2026-01-01T06:00:00.000Z');
  const daily2 = computeNextRun({ type: 'daily', time: '09:00' }, Date.parse('2026-01-01T06:00:00Z'), tz);
  assert.equal(new Date(daily2).toISOString(), '2026-01-02T06:00:00.000Z');

  const weekly = computeNextRun({ type: 'weekly', time: '16:00', dayOfWeek: 5 }, Date.parse('2026-01-01T12:00:00Z'), tz);
  assert.equal(new Date(weekly).toISOString(), '2026-01-02T13:00:00.000Z');

  const interval = computeNextRun({ type: 'interval', intervalMinutes: 30 }, Date.parse('2026-01-01T12:00:00Z'), tz);
  assert.equal(interval, Date.parse('2026-01-01T12:30:00Z'));

  assert.equal(parseLocalDateTime('2026-01-02 16:00', tz), Date.parse('2026-01-02T13:00:00Z'));
  assert.throws(() => parseLocalDateTime('2026-02-30 16:00', tz));
  assert.throws(() => computeNextRun({ type: 'daily', time: '25:00' }, Date.now(), tz));
});

test('timezone: daily schedule handles daylight saving change', () => {
  const { computeNextRun } = mods.timezone;
  const next = computeNextRun({ type: 'daily', time: '09:00' }, Date.parse('2026-03-07T15:00:00Z'), 'America/New_York');
  assert.equal(new Date(next).toISOString(), '2026-03-08T13:00:00.000Z');
});

test('AutoMod content checks detect bad words, invites, links and mentions', () => {
  const { evaluateMessageContent } = mods.automod;
  const settings = mods.serverConfig.deepMerge(mods.defaults.AUTOMOD_DEFAULTS, {
    bannedWords: ['badword', 'free nitro', 'ass'],
    mentions: { limit: 6 },
    links: { blockedDomains: ['bad.example.com'] },
  });

  assert.equal(evaluateMessageContent({ content: 'This is a BADWORD!', settings })?.type, 'banned_word');
  assert.equal(evaluateMessageContent({ content: 'free n1tr0 now', settings })?.type, 'banned_word');
  assert.equal(evaluateMessageContent({ content: 'This class is fine', settings }), null);
  assert.equal(evaluateMessageContent({ content: 'join discord.gg/example', settings })?.type, 'invite');
  assert.equal(evaluateMessageContent({ content: 'join discord.gg/example', settings: mods.serverConfig.deepMerge(settings, { invites: { allowInvites: true } }) }), null);
  assert.equal(evaluateMessageContent({ content: 'check https://bit.ly/abc', settings })?.type, 'suspicious_link');
  assert.equal(evaluateMessageContent({ content: 'check http://192.168.1.10/login', settings })?.type, 'suspicious_link');
  assert.equal(evaluateMessageContent({ content: 'check https://sub.bad.example.com/x', settings })?.type, 'suspicious_link');
  assert.equal(evaluateMessageContent({ content: 'check https://example.com/page', settings }), null);
  assert.equal(evaluateMessageContent({ content: 'hello', mentionCount: 7, settings })?.type, 'mass_mention');
  assert.equal(evaluateMessageContent({ content: 'hello', mentionCount: 0, hasEveryoneMention: true, settings })?.type, 'mass_mention');
  assert.equal(evaluateMessageContent({ content: 'hello', mentionCount: 6, settings }), null);
});

test('FAQ: seeding is idempotent and matching finds the right answer', () => {
  const { seedFaqEntries, findFaqMatch } = mods.community;
  const config = {
    rulesChannelId: '111111111111111111',
    supportChannelId: '222222222222222222',
    announcementChannelId: '333333333333333333',
  };
  assert.throws(() => mods.timezone.computeNextRun({ type: 'weekly', time: '16:00' }, Date.now(), 'Africa/Addis_Ababa'));
  const first = seedFaqEntries([], config);
  assert.equal(first.added, 5);
  assert.equal(first.entries.length, 5);
  const second = seedFaqEntries(first.entries, config);
  assert.equal(second.added, 0);

  const withFaq = { ...config, faq: first.entries };
  assert.match(findFaqMatch(withFaq, 'where can I find the server rules?').faq.answer, /<#111111111111111111>/);
  assert.match(findFaqMatch(withFaq, 'how do I appeal a ban').faq.answer, /\/community appeal/);
  assert.equal(findFaqMatch(withFaq, 'what is the weather today'), null);
});

test('AI: system prompt contains only public server context', () => {
  const guild = makeGuild();
  const config = {
    faq: [{ question: 'How do I get help?', answer: 'Ask in #support.' }],
    ai: mods.defaults.AI_DEFAULTS,
  };
  const prompt = mods.ai.buildSystemPrompt({ guild, config, behavior: 'friendly' });

  assert.match(prompt, /cannot perform moderation/);
  assert.match(prompt, /#general/);
  assert.match(prompt, /#support/);
  assert.match(prompt, /How do I get help/);
  assert.doesNotMatch(prompt, /mod-logs/);
  assert.doesNotMatch(prompt, /staff-secret/);
  assert.doesNotMatch(prompt, /GEMINI_API_KEY/);
});

test('AI: request payload uses history and keeps secrets out of the body', () => {
  const { buildGeminiPayload } = mods.ai;
  const payload = buildGeminiPayload({
    systemPrompt: 'SYSTEM RULES',
    prompt: 'Hello there',
    history: [
      { role: 'user', text: 'Earlier question' },
      { role: 'model', text: 'Earlier answer' },
    ],
    maxHistory: 8,
  });
  assert.equal(payload.system_instruction.parts[0].text, 'SYSTEM RULES');
  assert.equal(payload.contents.length, 3);
  assert.equal(payload.contents[2].parts[0].text, 'Hello there');
  assert.equal(payload.contents[1].role, 'model');
  assert.doesNotMatch(JSON.stringify(payload), /GEMINI_API_KEY|AIza/);
});

test('AI: member rate limits enforce cooldown and hourly quota', () => {
  const { reserveAiRateLimit, resetAiRateLimitsForTests } = mods.ai;
  resetAiRateLimitsForTests();
  const settings = { cooldownSeconds: 5, hourlyLimit: 2 };
  const base = 1_000_000_000;
  assert.equal(reserveAiRateLimit({ guildId: 'g', userId: 'u', settings, now: base }).allowed, true);
  const blockedByCooldown = reserveAiRateLimit({ guildId: 'g', userId: 'u', settings, now: base + 1000 });
  assert.equal(blockedByCooldown.allowed, false);
  assert.ok(blockedByCooldown.retryAfterSeconds > 0);
  assert.equal(reserveAiRateLimit({ guildId: 'g', userId: 'u', settings, now: base + 6000 }).allowed, true);
  const blockedByQuota = reserveAiRateLimit({ guildId: 'g', userId: 'u', settings, now: base + 12_000 });
  assert.equal(blockedByQuota.allowed, false);
  assert.ok(blockedByQuota.retryAfterSeconds > 0);
  resetAiRateLimitsForTests();
});

test('permissions: configured admin role and native permissions grant setup access', () => {
  const { memberHasAdminAccess } = mods.serverConfig;
  const noPerms = { has: () => false };
  const yesPerms = { has: (flag) => flag === PermissionFlagsBits.ManageGuild };
  const member = (overrides = {}) => ({
    id: 'user1',
    guild: { ownerId: 'owner1' },
    permissions: noPerms,
    roles: { cache: new Map() },
    ...overrides,
  });

  assert.equal(memberHasAdminAccess(member(), { adminRole: 'role1' }), false);
  assert.equal(memberHasAdminAccess(member({ roles: { cache: new Map([['role1', {}]]) } }), { adminRole: 'role1' }), true);
  assert.equal(memberHasAdminAccess(member({ permissions: yesPerms }), {}), true);
  assert.equal(memberHasAdminAccess(member({ id: 'owner1' }), {}), true);
});

test('setup: preview reuses matching roles and channels and creates only missing ones', async () => {
  const guild = makeGuild();
  const config = { modRole: 'role-mod', autoRole: null, setup: { completed: false } };
  const plan = mods.setup.buildSetupPlan(guild, config, { channelId: 'ch-welcome' });

  const role = (key) => plan.rolePlans.find((entry) => entry.key === key);
  const channel = (key) => plan.channelPlans.find((entry) => entry.key === key);

  assert.equal(role('modRole').action, 'reuse');
  assert.equal(role('modRole').roleId, 'role-mod');
  assert.equal(role('autoRole').action, 'reuse');
  assert.equal(role('autoRole').roleId, 'role-members');
  assert.equal(role('adminRole').action, 'create');
  assert.equal(role('supportRole').action, 'skip');

  assert.equal(channel('welcome').action, 'reuse');
  assert.equal(channel('welcome').channelId, 'ch-welcome');
  assert.equal(channel('announcement').action, 'reuse');
  assert.equal(channel('support').action, 'reuse');
  assert.equal(channel('rules').action, 'create');
  assert.equal(channel('modLogs').action, 'create');
  assert.equal(channel('reports').action, 'create');
  assert.equal(channel('suggestions').action, 'create');
  assert.equal(channel('rules').parentId, 'cat-info');
  assert.equal(plan.summary.channelsToCreate.length, 4);
  assert.equal(plan.warnings.some((warning) => /already completed/.test(warning)), false);
  assert.equal(mods.setup.normalizeName('👋-Welcome!'), 'welcome');
});

test('setup: apply creates missing objects, saves config, and a second run creates no duplicates', async () => {
  const guild = makeGuild();
  const client = { db: new FakeStore() };
  const beforeCounts = {
    roles: guild.roles.cache.size,
    channels: guild.channels.cache.size,
  };

  const firstPlan = await mods.setup.stageSetupPlan(client, guild, 'admin1');
  assert.equal(firstPlan.guildId, guild.id);
  const first = await mods.setup.applySetupPlan(client, guild, firstPlan.planId, 'admin1');

  assert.deepEqual(first.createdRoles, ['Admin']);
  assert.deepEqual(first.createdChannels.sort(), ['mod-logs', 'reports', 'rules', 'suggestions']);
  assert.equal(first.failed.length, 0);
  assert.equal(first.faqAdded, 5);
  assert.equal(first.announcementsSeeded, true);
  // Only the newly created #rules channel gets a starter message; the existing #welcome is left untouched.
  assert.equal(guild.sentMessages.length, 1);
  assert.match(guild.sentMessages[0].payload.embeds[0].toJSON().title, /Server Rules/);

  const savedConfig = await client.db.get(`guild:${guild.id}:config`);
  assert.equal(savedConfig.setup.completed, true);
  assert.equal(savedConfig.adminRole, guild.roles.cache.valuesArray().find((role) => role.name === 'Admin').id);
  assert.equal(savedConfig.modRole, 'role-mod');
  assert.equal(savedConfig.autoRole, 'role-members');
  assert.equal(savedConfig.timezone, 'Africa/Addis_Ababa');
  assert.equal(savedConfig.logging.enabled, true);
  assert.equal(savedConfig.automation.milestonesEnabled, true);
  const modLogsId = savedConfig.logging.channels.audit;
  const modLogs = guild.channels.cache.get(modLogsId);
  const everyoneOverwrite = modLogs.overwrites.find((entry) => entry.id === guild.id);
  assert.ok(everyoneOverwrite.deny.includes(PermissionFlagsBits.ViewChannel));

  const welcomeConfig = await client.db.get(`guild:${guild.id}:welcome`);
  assert.equal(welcomeConfig.enabled, true);
  assert.equal(welcomeConfig.channelId, 'ch-welcome');
  assert.ok(welcomeConfig.roleIds.includes('role-members'));

  const announcementStore = await client.db.get(`guild:${guild.id}:announcements`);
  assert.equal(announcementStore.seeded, true);
  assert.equal(announcementStore.definitions.length, 2);
  assert.equal(announcementStore.definitions[0].schedule.type, 'daily');

  const afterFirst = {
    roles: guild.roles.cache.size,
    channels: guild.channels.cache.size,
  };
  assert.equal(afterFirst.roles, beforeCounts.roles + 1);
  assert.equal(afterFirst.channels, beforeCounts.channels + 4);

  const secondPlan = await mods.setup.stageSetupPlan(client, guild, 'admin2');
  const second = await mods.setup.applySetupPlan(client, guild, secondPlan.planId, 'admin2');

  assert.deepEqual(second.createdRoles, []);
  assert.deepEqual(second.createdChannels, []);
  assert.equal(second.failed.length, 0);
  assert.equal(second.faqAdded, 0);
  assert.equal(second.announcementsSeeded, false);
  assert.equal(guild.roles.cache.size, afterFirst.roles);
  assert.equal(guild.channels.cache.size, afterFirst.channels);
  assert.equal(guild.sentMessages.length, 1);
});

test('announcements: a due item posts once and stays posted across ticks', async () => {
  const guild = makeGuild();
  const client = {
    db: new FakeStore(),
    isReady: () => true,
    guilds: { cache: new Map([[guild.id, guild]]) },
  };
  await client.db.set(`guild:${guild.id}:config`, { timezone: 'Africa/Addis_Ababa', automation: { enabled: true } });

  const definition = await mods.announcements.addAnnouncement(client, guild, {
    name: 'Test reminder',
    channelId: 'ch-announcements',
    message: 'This is a scheduled test.',
    schedule: 'interval',
    intervalMinutes: 15,
  });
  assert.ok(definition.nextRunAt > Date.now());

  const store = await mods.announcements.getAnnouncementStore(client, guild.id);
  store.definitions[0].nextRunAt = Date.now() - 1000;
  await mods.announcements.saveAnnouncementStore(client, guild.id, store);

  const first = await mods.announcements.runAnnouncementTick(client);
  assert.equal(first.sent, 1);
  assert.equal(guild.sentMessages.length, 1);
  assert.equal(guild.sentMessages[0].channelId, 'ch-announcements');

  const afterStore = await mods.announcements.getAnnouncementStore(client, guild.id);
  assert.ok(afterStore.definitions[0].nextRunAt > Date.now());
  assert.ok(afterStore.definitions[0].lastRunAt);
  assert.equal(afterStore.definitions[0].lastError, null);

  // A second tick, and a simulated restart with the same database, must not repost it.
  const second = await mods.announcements.runAnnouncementTick(client);
  assert.equal(second.sent, 0);
  const restartedClient = { ...client };
  const third = await mods.announcements.runAnnouncementTick(restartedClient);
  assert.equal(third.sent, 0);
  assert.equal(guild.sentMessages.length, 1);
});

test('settings: timezone and milestone interval validate and persist', async () => {
  const { getGuildConfig } = mods.guildConfig;
  const client = { db: new FakeStore() };
  const guild = makeGuild();
  await client.db.set(`guild:${guild.id}:config`, {});
  const current = await getGuildConfig(client, guild.id);

  const updated = await mods.serverConfig.setGuildSetting(client, guild, current, 'timezone', 'Africa/Nairobi', 'admin1');
  assert.equal(updated.value, 'Africa/Nairobi');
  const saved = await getGuildConfig(client, guild.id);
  assert.equal(saved.timezone, 'Africa/Nairobi');

  await assert.rejects(
    mods.serverConfig.setGuildSetting(client, guild, saved, 'timezone', 'Mars/Olympus', 'admin1'),
    /Invalid timezone/,
  );
  await mods.serverConfig.setGuildSetting(client, guild, saved, 'milestone_interval', '25', 'admin1');
  const savedAgain = await getGuildConfig(client, guild.id);
  assert.equal(savedAgain.timezone, 'Africa/Nairobi');
  assert.equal(savedAgain.automation.milestoneInterval, 25);
  await assert.rejects(
    mods.serverConfig.setGuildSetting(client, guild, savedAgain, 'milestone_interval', '5', 'admin1'),
    /10 to 100000/,
  );
});

test('commands: all 100 top-level commands load with valid names and option limits', async () => {
  const client = { commands: new Collection() };
  await mods.loader.loadCommands(client);
  const names = [...client.commands.keys()];

  assert.equal(client.commands.size, 100);
  for (const name of ['setup', 'ai', 'community']) assert.ok(names.includes(name), `${name} should load`);
  assert.equal(names.includes('support'), false);
  assert.equal(names.includes('slut'), false);

  for (const command of client.commands.values()) {
    const json = command.data.toJSON();
    assert.ok(json.name.length <= 32, `${json.name} name too long`);
    assert.ok(json.description.length <= 110, `${json.name} description too long`);
    assert.ok((json.options || []).length <= 25, `${json.name} has more than 25 top-level options`);
    for (const option of json.options || []) {
      assert.ok(option.description.length <= 110, `${json.name}:${option.name} description too long`);
      assert.ok((option.options || []).length <= 25, `${json.name}:${option.name} has more than 25 options`);
      for (const nested of option.options || []) {
        assert.ok(nested.name.length <= 32, `${json.name}:${option.name}:${nested.name} name too long`);
        assert.ok(nested.description.length <= 110, `${json.name}:${option.name}:${nested.name} description too long`);
        assert.ok((nested.options || []).length <= 25, `${json.name}:${option.name}:${nested.name} has more than 25 options`);
      }
    }
  }

  const setup = client.commands.get('setup').data.toJSON();
  const groups = setup.options.filter((option) => option.type === 2).map((option) => option.name).sort();
  assert.deepEqual(groups, ['ai', 'announcements', 'appeals', 'automod', 'faq', 'settings']);
});

test('interactions: all button, select menu and modal handlers load', async () => {
  const client = {
    buttons: new Collection(),
    selectMenus: new Collection(),
    modals: new Collection(),
  };
  await mods.interactionLoader.default(client);

  assert.equal(client.buttons.has('setup_confirm'), true);
  assert.equal(client.buttons.has('setup_cancel'), true);
  for (const name of ['suggest_up', 'suggest_down', 'suggest_accept', 'suggest_deny']) {
    assert.equal(client.buttons.has(name), true, `${name} should load`);
  }
  assert.ok(client.selectMenus.size > 0);
  assert.ok(client.modals.size > 0);
});

// ---------------------------------------------------------------------------
// Fake Discord guild helper
// ---------------------------------------------------------------------------

function makeGuild() {
  const everyone = { id: 'g1', name: '@everyone', position: 0, managed: false };
  const roles = new FakeCollection([
    ['g1', everyone],
    ['role-members', { id: 'role-members', name: 'Members', position: 2, managed: false }],
    ['role-mod', { id: 'role-mod', name: 'Moderator', position: 3, managed: false }],
    ['role-bot', { id: 'role-bot', name: 'Bot', position: 50, managed: true }],
  ]);

  const allPermissions = new Set(Object.values(PermissionFlagsBits));
  const allowAll = {
    has: (flags) => {
      const list = Array.isArray(flags) ? flags : [flags];
      return list.every((flag) => allPermissions.has(flag));
    },
  };
  const denyAll = { has: () => false };

  const makeChannel = (id, name, type, rawPosition, parentId = null, extra = {}) => ({
    id,
    name,
    type,
    rawPosition,
    parentId,
    isTextBased: () => type === ChannelType.GuildText || type === ChannelType.GuildAnnouncement,
    isThread: () => false,
    permissionsFor: () => allowAll,
    ...extra,
  });

  const channels = new FakeCollection([
    ['cat-info', makeChannel('cat-info', 'Information', ChannelType.GuildCategory, 0)],
    ['ch-general', makeChannel('ch-general', 'general', ChannelType.GuildText, 1, 'cat-info')],
    ['ch-support', makeChannel('ch-support', 'support', ChannelType.GuildText, 2, 'cat-info')],
    ['ch-welcome', makeChannel('ch-welcome', 'welcome', ChannelType.GuildText, 3, 'cat-info')],
    ['ch-announcements', makeChannel('ch-announcements', 'announcements', ChannelType.GuildText, 4, 'cat-info')],
    ['ch-secret', makeChannel('ch-secret', 'staff-secret', ChannelType.GuildText, 5, null, { permissionsFor: () => denyAll })],
  ]);

  const guild = {
    id: 'g1',
    name: 'Test Server',
    description: 'A friendly test community.',
    memberCount: 42,
    roles: { cache: roles, everyone },
    channels: { cache: channels },
    members: {
      me: {
        id: 'bot1',
        permissions: { has: () => true },
        roles: { highest: { id: 'role-bot', position: 50 } },
      },
    },
    sentMessages: [],
  };

  for (const channel of channels.values()) {
    channel.send = async (payload) => {
      guild.sentMessages.push({ channelId: channel.id, payload });
      return { id: `msg-${guild.sentMessages.length}` };
    };
  }

  guild.roles.create = async ({ name, color = 0, permissions = [] }) => {
    const id = `role-new-${roles.size}`;
    const role = {
      id,
      name,
      color,
      position: 4,
      managed: false,
      permissions,
      isEveryone: () => false,
    };
    roles.set(id, role);
    return role;
  };

  guild.channels.create = async ({ name, type, parent, permissionOverwrites = [], topic = '' }) => {
    const id = `ch-new-${channels.size}`;
    const overwrites = permissionOverwrites.map((entry) => ({
      id: entry.id,
      allow: Array.isArray(entry.allow) ? entry.allow : [],
      deny: Array.isArray(entry.deny) ? entry.deny : [],
    }));
    const channel = makeChannel(id, name, type, channels.size, parent || null, {
      topic,
      overwrites,
      permissionOverwrites: { cache: new Map(overwrites.map((entry) => [entry.id, entry])) },
      send: async (payload) => {
        guild.sentMessages.push({ channelId: id, payload });
        return { id: `msg-${guild.sentMessages.length}` };
      },
    });
    channel.send = async (payload) => {
      guild.sentMessages.push({ channelId: id, payload });
      return { id: `msg-${guild.sentMessages.length}` };
    };
    channels.set(id, channel);
    return channel;
  };

  return guild;
}
