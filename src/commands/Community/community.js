import {
  MessageFlags,
  PermissionFlagsBits,
  SlashCommandBuilder,
} from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { getGuildConfig } from '../../services/config/guildConfig.js';
import {
  getAiConfig,
  getConfiguredIds,
  getFaqEntries,
  getGuildTimezone,
} from '../../services/serverConfigService.js';
import {
  createSuggestion,
  findFaqMatch,
  submitAppeal,
} from '../../services/communityService.js';

function isPubliclyVisible(channel, guild) {
  const everyone = guild.roles?.everyone;
  if (!channel || !everyone) return false;
  return Boolean(channel.permissionsFor?.(everyone)?.has?.(PermissionFlagsBits.ViewChannel));
}

function publicChannelLine(guild, label, id) {
  const channel = id ? guild.channels.cache.get(id) : null;
  if (!channel || !isPubliclyVisible(channel, guild)) return null;
  return `• **${label}:** <#${id}>`;
}

function buildServerInfoEmbed(guild, config) {
  const ids = getConfiguredIds(config);
  const ai = getAiConfig(config);
  const channelLines = [
    publicChannelLine(guild, 'Rules', ids.rules),
    publicChannelLine(guild, 'Announcements', ids.announcement),
    publicChannelLine(guild, 'Support', ids.support),
    publicChannelLine(guild, 'Suggestions', ids.suggestions),
    publicChannelLine(guild, 'Welcome', ids.welcome),
  ].filter(Boolean);

  return createEmbed({
    title: `ℹ️ ${guild.name}`,
    description: guild.description || 'Welcome to the server! Here is how to get around.',
    color: 'primary',
    thumbnail: guild.iconURL?.({ size: 256 }) || null,
    fields: [
      { name: 'Community', value: `**${guild.memberCount}** members\nTimezone: **${getGuildTimezone(config)}**`, inline: true },
      {
        name: 'Helpful commands',
        value: [
          '`/help` — browse all commands',
          '`/community faq` — common questions',
          '`/community suggest` — share an idea',
          '`/community appeal` — appeal a moderation case',
          '`/poll` — create a poll',
          '`/reactroles` — pick roles',
          ai.enabled ? '`/ai ask` — ask the AI assistant' : null,
        ].filter(Boolean).join('\n'),
        inline: false,
      },
      {
        name: 'Places to go',
        value: channelLines.length ? channelLines.join('\n') : 'Use `/community faq` or ask a moderator for help.',
        inline: false,
      },
    ],
    footer: 'Use /community faq <question> for an instant answer',
    timestamp: new Date(),
  });
}

export default {
  data: new SlashCommandBuilder()
    .setName('community')
    .setDescription('FAQ, suggestions, appeals and server information')
    .addSubcommand((sub) => sub
      .setName('suggest')
      .setDescription('Share an idea for the server')
      .addStringOption((option) => option
        .setName('idea')
        .setDescription('Describe your idea (10-1000 characters)')
        .setRequired(true)
        .setMaxLength(1000))
      .addBooleanOption((option) => option
        .setName('anonymous')
        .setDescription('Hide your name on the suggestion')
        .setRequired(false)))
    .addSubcommand((sub) => sub
      .setName('faq')
      .setDescription('Browse frequently asked questions or search for an answer')
      .addStringOption((option) => option
        .setName('question')
        .setDescription('Ask a question in your own words')
        .setRequired(false)
        .setMaxLength(200)))
    .addSubcommand((sub) => sub
      .setName('appeal')
      .setDescription('Appeal a warning, timeout, kick or ban case')
      .addIntegerOption((option) => option
        .setName('case_id')
        .setDescription('Your moderation case number')
        .setRequired(true)
        .setMinValue(1))
      .addStringOption((option) => option
        .setName('reason')
        .setDescription('Explain why the action should be reviewed (10-1000 characters)')
        .setRequired(true)
        .setMaxLength(1000)))
    .addSubcommand((sub) => sub.setName('info').setDescription('Show server information and helpful commands')),

  category: 'community',

  async execute(interaction, guildConfig, client) {
    const guild = interaction.guild;
    const sub = interaction.options.getSubcommand();
    const ephemeral = sub === 'suggest' || sub === 'appeal';
    const deferred = await InteractionHelper.safeDefer(
      interaction,
      ephemeral ? { flags: MessageFlags.Ephemeral } : {},
    );
    if (!deferred) return;

    try {
      if (!guild) throw new Error('This command can only be used inside the Discord server.');

      if (sub === 'suggest') {
        const suggestion = await createSuggestion(client, guild, guildConfig, {
          authorId: interaction.user.id,
          content: interaction.options.getString('idea', true),
          anonymous: interaction.options.getBoolean('anonymous') || false,
        });
        await InteractionHelper.safeEditReply(interaction, {
          embeds: [createEmbed({
            title: '✅ Suggestion posted',
            description: `Your suggestion is **#${suggestion.id}**. Members can vote on it in <#${suggestion.channelId}>.`,
            color: 'success',
          })],
        });
        return;
      }

      if (sub === 'faq') {
        const entries = getFaqEntries(guildConfig);
        if (entries.length === 0) {
          await InteractionHelper.safeEditReply(interaction, {
            embeds: [createEmbed({
              title: '❓ FAQ',
              description: 'No FAQ entries are configured yet. Ask an administrator to add some with `/setup faq add`.',
              color: 'info',
            })],
          });
          return;
        }

        const query = interaction.options.getString('question');
        if (query) {
          const match = findFaqMatch(guildConfig, query);
          if (match) {
            await InteractionHelper.safeEditReply(interaction, {
              embeds: [createEmbed({
                title: match.faq.question,
                description: match.faq.answer,
                color: 'primary',
                footer: 'Answered from the server FAQ',
              })],
            });
          } else {
            const questions = entries.slice(0, 12).map((entry, index) => `**${index + 1}.** ${entry.question}`).join('\n');
            await InteractionHelper.safeEditReply(interaction, {
              embeds: [createEmbed({
                title: 'No exact FAQ match',
                description: `I could not match that question. Try rephrasing it, or ask in the support channel.\n\n**Available questions:**\n${questions}`.slice(0, 4096),
                color: 'info',
              })],
            });
          }
          return;
        }

        const list = entries.slice(0, 10).map((entry) => `**${entry.question}**\n${String(entry.answer).slice(0, 450)}${entry.answer.length > 450 ? '…' : ''}`).join('\n\n');
        await InteractionHelper.safeEditReply(interaction, {
          embeds: [createEmbed({
            title: '❓ Frequently asked questions',
            description: list.slice(0, 4096),
            color: 'primary',
            footer: entries.length > 10 ? `Showing 10 of ${entries.length}. Ask /community faq question:<your question>` : 'Ask /community faq question:<your question>',
          })],
        });
        return;
      }

      if (sub === 'appeal') {
        try {
          const result = await submitAppeal(client, guild, guildConfig, {
            userId: interaction.user.id,
            userTag: interaction.user.tag,
            caseId: interaction.options.getInteger('case_id', true),
            reason: interaction.options.getString('reason', true),
            source: 'server',
          });
          await InteractionHelper.safeEditReply(interaction, {
            embeds: [createEmbed({
              title: '✅ Appeal submitted',
              description: `Appeal **#${result.appeal.id}** for case **#${result.appeal.caseId}** was sent to the staff team. You will get a direct message when it is reviewed.`,
              color: 'success',
            })],
          });
        } catch (error) {
          await InteractionHelper.safeEditReply(interaction, {
            embeds: [createEmbed({
              title: 'Appeal could not be submitted',
              description: error.message || 'Please check the case number and try again.',
              color: 'error',
            })],
          });
        }
        return;
      }

      if (sub === 'info') {
        const freshConfig = await getGuildConfig(client, guild.id);
        await InteractionHelper.safeEditReply(interaction, {
          embeds: [buildServerInfoEmbed(guild, freshConfig)],
        });
        return;
      }

      throw new Error('Unknown community command.');
    } catch (error) {
      logger.warn('Community command failed', { guildId: guild?.id, userId: interaction.user?.id, sub, error: error.message });
      await InteractionHelper.safeEditReply(interaction, {
        embeds: [createEmbed({
          title: 'Something went wrong',
          description: String(error.message || 'Please try again in a moment.').slice(0, 1500),
          color: 'error',
        })],
      }).catch(() => {});
    }
  },
};
