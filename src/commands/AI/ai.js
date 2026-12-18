import { MessageFlags, SlashCommandBuilder } from 'discord.js';
import { InteractionHelper } from '../../utils/interactionHelper.js';
import { createEmbed } from '../../utils/embeds.js';
import { logger } from '../../utils/logger.js';
import { getGuildConfig } from '../../services/config/guildConfig.js';
import { getAiConfig, isAiKeyConfigured } from '../../services/serverConfigService.js';
import {
  AiServiceError,
  askAi,
  clearAiHistory,
} from '../../services/aiService.js';

export default {
  data: new SlashCommandBuilder()
    .setName('ai')
    .setDescription('Ask the server AI assistant or manage your AI history')
    .addSubcommand((sub) => sub
      .setName('ask')
      .setDescription('Ask the AI assistant a question about the server or general topics')
      .addStringOption((option) => option
        .setName('prompt')
        .setDescription('Your question (max 1500 characters)')
        .setRequired(true)
        .setMaxLength(1500)))
    .addSubcommand((sub) => sub.setName('clear').setDescription('Clear your saved AI conversation history'))
    .addSubcommand((sub) => sub.setName('status').setDescription('Check if the AI assistant is available')),

  category: 'ai',

  async execute(interaction, guildConfig, client) {
    const deferred = await InteractionHelper.safeDefer(interaction, { flags: MessageFlags.Ephemeral });
    if (!deferred) return;

    try {
      if (!interaction.guild) throw new Error('Use this command inside the Discord server.');
      const sub = interaction.options.getSubcommand();
      const config = await getGuildConfig(client, interaction.guild.id);
      const settings = getAiConfig(config);

      if (sub === 'ask') {
        const prompt = interaction.options.getString('prompt', true);
        try {
          const result = await askAi(
            client,
            interaction.guild,
            config,
            interaction.member || { id: interaction.user.id },
            prompt,
          );
          await InteractionHelper.safeEditReply(interaction, {
            embeds: [createEmbed({
              title: '🤖 AI Assistant',
              description: result.text,
              color: 'primary',
              footer: `Model: ${result.model} • ${result.remaining} request(s) left this hour`,
            })],
            allowedMentions: { parse: [] },
          });
        } catch (error) {
          if (!(error instanceof AiServiceError)) throw error;
          await InteractionHelper.safeEditReply(interaction, {
            embeds: [createEmbed({
              title: 'AI Assistant',
              description: error.userMessage,
              color: error.code === 'AI_RATE_LIMITED' ? 'warning' : 'error',
            })],
          });
        }
        return;
      }

      if (sub === 'clear') {
        const cleared = await clearAiHistory(client, interaction.guild.id, interaction.user.id);
        await InteractionHelper.safeEditReply(interaction, {
          embeds: [createEmbed({
            title: cleared ? '🧹 AI history cleared' : 'AI history',
            description: cleared ? 'Your saved AI conversation for this server was removed.' : 'I could not clear your history right now. Please try again.',
            color: cleared ? 'success' : 'error',
          })],
        });
        return;
      }

      if (sub === 'status') {
        let description;
        if (!settings.enabled) description = 'The AI assistant is disabled on this server.';
        else if (!isAiKeyConfigured()) description = 'The AI assistant is enabled, but the server has not added its API key yet.';
        else {
          const modeText = settings.mode === 'command'
            ? 'Use `/ai ask` to ask a question.'
            : settings.mode === 'mention'
              ? `Mention the bot or use \`/ai ask\`${settings.channelId ? ` in <#${settings.channelId}>` : ''}.`
              : `Every message in <#${settings.channelId}> gets an AI reply. \`/ai ask\` also works.`;
          description = `**AI assistant is online.**\n${modeText}\nLimits: ${settings.cooldownSeconds}s between requests and ${settings.hourlyLimit} requests per hour per member.`;
        }
        await InteractionHelper.safeEditReply(interaction, {
          embeds: [createEmbed({
            title: '🤖 AI Assistant status',
            description,
            color: settings.enabled && isAiKeyConfigured() ? 'success' : 'info',
          })],
        });
        return;
      }

      throw new Error('Unknown AI subcommand.');
    } catch (error) {
      if (!(error instanceof AiServiceError)) {
        logger.warn('AI command failed', { guildId: interaction.guildId, userId: interaction.user?.id, error: error.message });
      }
      await InteractionHelper.safeEditReply(interaction, {
        embeds: [createEmbed({
          title: 'AI Assistant',
          description: error instanceof AiServiceError ? error.userMessage : String(error.message || 'Please try again later.').slice(0, 1500),
          color: 'error',
        })],
      }).catch(() => {});
    }
  },
};
