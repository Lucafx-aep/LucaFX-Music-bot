import { MessageFlags } from 'discord.js';
import { createEmbed } from '../../../utils/embeds.js';
import { logger } from '../../../utils/logger.js';
import { getGuildConfig } from '../../../services/config/guildConfig.js';
import { memberHasAdminAccess } from '../../../services/serverConfigService.js';
import {
  applySetupPlan,
  cancelSetupPlan,
  formatSetupResultEmbed,
  getPendingSetupPlan,
} from '../../../services/setupService.js';

async function deny(interaction, message) {
  await interaction.reply({
    embeds: [createEmbed({ title: 'Permission denied', description: message, color: 'error' })],
    flags: MessageFlags.Ephemeral,
  }).catch(() => {});
}

export default [
  {
    name: 'setup_confirm',
    async execute(interaction, client, args) {
      const [planId] = args;
      const guild = interaction.guild;
      if (!guild) return;

      const config = await getGuildConfig(client, guild.id);
      if (!memberHasAdminAccess(interaction.member, config)) {
        await deny(interaction, 'Only administrators can apply server setup.');
        return;
      }

      const pending = await getPendingSetupPlan(client, guild.id);
      if (!pending || String(pending.planId) !== String(planId)) {
        await interaction.reply({
          embeds: [createEmbed({ title: 'Setup plan expired', description: 'Run `/setup preview` to make a new plan.', color: 'warning' })],
          flags: MessageFlags.Ephemeral,
        }).catch(() => {});
        return;
      }

      await interaction.deferUpdate();
      try {
        const result = await applySetupPlan(client, guild, planId, interaction.user.id);
        await interaction.editReply({ embeds: [formatSetupResultEmbed(result)], components: [], allowedMentions: { parse: [] } });
      } catch (error) {
        logger.warn('Setup confirm failed', { guildId: guild.id, userId: interaction.user.id, error: error.message });
        await interaction.editReply({
          embeds: [createEmbed({ title: 'Setup could not complete', description: String(error.message).slice(0, 1500), color: 'error' })],
          components: [],
        }).catch(() => {});
      }
    },
  },
  {
    name: 'setup_cancel',
    async execute(interaction, client, args) {
      const [planId] = args;
      const guild = interaction.guild;
      if (!guild) return;

      const config = await getGuildConfig(client, guild.id);
      if (!memberHasAdminAccess(interaction.member, config)) {
        await deny(interaction, 'Only administrators can cancel server setup.');
        return;
      }

      const pending = await getPendingSetupPlan(client, guild.id);
      if (pending && String(pending.planId) === String(planId)) {
        await cancelSetupPlan(client, guild.id);
      }
      await interaction.update({
        embeds: [createEmbed({ title: 'Setup cancelled', description: 'No roles or channels were changed.', color: 'secondary' })],
        components: [],
      }).catch(() => {});
    },
  },
];
