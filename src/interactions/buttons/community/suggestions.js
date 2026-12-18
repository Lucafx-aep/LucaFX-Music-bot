import { MessageFlags } from 'discord.js';
import { createEmbed } from '../../../utils/embeds.js';
import { logger } from '../../../utils/logger.js';
import { getGuildConfig } from '../../../services/config/guildConfig.js';
import { memberHasAdminAccess } from '../../../services/serverConfigService.js';
import {
  buildSuggestionMessage,
  getSuggestionStore,
  saveSuggestionStore,
} from '../../../services/communityService.js';

async function handleVote(interaction, client, args, direction) {
  if (!interaction.guild) return;
  const id = Number(args[0]);
  const store = await getSuggestionStore(client, interaction.guild.id);
  const suggestion = store.items.find((entry) => entry.id === id);
  if (!suggestion) {
    await interaction.reply({ content: 'This suggestion is no longer available.', flags: MessageFlags.Ephemeral }).catch(() => {});
    return;
  }
  if (suggestion.status !== 'open') {
    await interaction.reply({ content: 'Voting is closed for this suggestion.', flags: MessageFlags.Ephemeral }).catch(() => {});
    return;
  }

  suggestion.votes = suggestion.votes || { up: [], down: [] };
  suggestion.votes.up = Array.isArray(suggestion.votes.up) ? suggestion.votes.up : [];
  suggestion.votes.down = Array.isArray(suggestion.votes.down) ? suggestion.votes.down : [];
  const userId = interaction.user.id;
  const addTo = direction === 'up' ? suggestion.votes.up : suggestion.votes.down;
  const removeFrom = direction === 'up' ? suggestion.votes.down : suggestion.votes.up;

  if (addTo.includes(userId)) {
    addTo.splice(addTo.indexOf(userId), 1);
  } else {
    addTo.push(userId);
    const otherIndex = removeFrom.indexOf(userId);
    if (otherIndex !== -1) removeFrom.splice(otherIndex, 1);
  }

  await saveSuggestionStore(client, interaction.guild.id, store);
  await interaction.update(buildSuggestionMessage(suggestion)).catch(() => {});
}

async function handleReview(interaction, client, args, decision) {
  if (!interaction.guild) return;
  const config = await getGuildConfig(client, interaction.guild.id);
  if (!memberHasAdminAccess(interaction.member, config)) {
    await interaction.reply({
      embeds: [createEmbed({ title: 'Permission denied', description: 'Only administrators can accept or decline suggestions.', color: 'error' })],
      flags: MessageFlags.Ephemeral,
    }).catch(() => {});
    return;
  }

  const id = Number(args[0]);
  const store = await getSuggestionStore(client, interaction.guild.id);
  const suggestion = store.items.find((entry) => entry.id === id);
  if (!suggestion) {
    await interaction.reply({ content: 'This suggestion is no longer available.', flags: MessageFlags.Ephemeral }).catch(() => {});
    return;
  }
  if (suggestion.status !== 'open') {
    await interaction.reply({ content: `Suggestion #${id} was already ${suggestion.status}.`, flags: MessageFlags.Ephemeral }).catch(() => {});
    return;
  }

  suggestion.status = decision === 'accept' ? 'accepted' : 'denied';
  suggestion.reviewedBy = interaction.user.id;
  suggestion.reviewedAt = new Date().toISOString();
  await saveSuggestionStore(client, interaction.guild.id, store);
  await interaction.update(buildSuggestionMessage(suggestion)).catch(() => {});
}

export default [
  {
    name: 'suggest_up',
    async execute(interaction, client, args) {
      await handleVote(interaction, client, args, 'up');
    },
  },
  {
    name: 'suggest_down',
    async execute(interaction, client, args) {
      await handleVote(interaction, client, args, 'down');
    },
  },
  {
    name: 'suggest_accept',
    async execute(interaction, client, args) {
      await handleReview(interaction, client, args, 'accept');
    },
  },
  {
    name: 'suggest_deny',
    async execute(interaction, client, args) {
      await handleReview(interaction, client, args, 'deny');
    },
  },
];
