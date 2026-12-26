import {
  ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags,
  PermissionFlagsBits, SlashCommandBuilder,
} from "discord.js";
import type { TicketStore } from "../interactions/tickets.js";
import type { Command } from "./index.js";

const guides = [
  {
    value: "tickets", name: "Support tickets",
    steps: [
      "Create a category for new tickets, a staff role and a private text channel for transcripts. Hide the log from @everyone and give Relay and staff access.",
      "As an **Administrator**, run `/setup tickets`. Select the category, log channel and staff role. You can also save these in **Routing & Defaults** on the dashboard.",
      "A default ticket type is included. To add intake questions or route requests to different teams, edit **Ticket Types** on the dashboard.",
      "In a channel members can see, run `/ticket panel` with **Manage Channels**. Choose buttons or a dropdown.",
      "Open a test ticket from the panel. Have staff run `/ticket close` inside it and check the private log for the transcript.",
    ],
    tip: "Relay needs Manage Channels and Manage Roles to create private channels. For saved replies and auto-close timers, open **Routing & Defaults**. Staff can send a saved reply with `/r`.",
  },
  {
    value: "roles", name: "Self-assignable roles",
    steps: [
      "Create the roles in **Server Settings → Roles**. Only offer roles that are safe for anyone to have.",
      "Give Relay **Manage Roles** and move its role above every role you want it to assign.",
      "With **Manage Roles**, run `/roles panel` in the destination channel. Enter a title and choose up to five roles below your own.",
      "Press a button once to get the role and again to remove it.",
    ],
    tip: "Skip @everyone and roles managed by integrations. Relay cannot assign them.",
  },
  {
    value: "monitors", name: "Uptime monitors",
    steps: [
      "With **Manage Channels**, run `/status setup` where you want the live status message.",
      "For a website, select **HTTP** and enter a public URL like `https://example.com` as the address. For **Minecraft Java** (the default), enter a host like `play.example.com:25565`.",
      "Set `alerts` if you want outage and recovery messages. Check that Relay can post in both channels.",
    ],
    tip: "HTTP expects status 200 by default. Set `expected_status` to 0 for any 2xx response. To stop a monitor, use `/status remove` with its ID from **Monitors & Roles**.",
  },
  {
    value: "forums", name: "Forum automation",
    steps: [
      "Create a Discord forum channel and any tags you want Relay to apply.",
      "On the dashboard, open **Forums** and select the channel. Start with one auto-reaction, enable the rule and save it.",
      "Create a new post to test the reaction. Add resolution buttons or an upvote threshold when ready.",
    ],
    tip: "Give Relay Add Reactions and Send Messages in Threads. Filtering reactions needs Manage Messages. Tagging, locking and archiving need Manage Threads.",
  },
];

function ticketHint(store: TicketStore, guildId: string) {
  const settings = store.settings.get(guildId);
  if (!settings?.ticket_category_id || !settings.ticket_log_channel_id || !settings.staff_role_id) {
    return "Start with a private log channel, a ticket category and a staff role. See `/help topic:tickets` for the steps.";
  }
  const count = store.ticketTypes.list(guildId).length;
  if (!count) return "Add a ticket type under **Ticket Types** before publishing a panel.";
  if (count > 25) return "Use **Publish Panel** on the dashboard to choose up to 25 types per panel.";
  if (!store.ticketPanels.list(guildId).length) {
    return "Ticket settings saved. Run `/ticket panel` in your support channel with **Manage Channels**.";
  }
  return "Relay has a panel on file. Open a test ticket and check that closing it sends a transcript to the private log.";
}

export const help: Command = {
  data: new SlashCommandBuilder().setName("help").setDescription("Get started with Relay or follow a setup guide")
    .addStringOption(option => option.setName("topic").setDescription("Choose a step-by-step guide")
      .addChoices(...guides.map(({ name, value }) => ({ name, value })))),
  async execute(i, store) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const topic = i.options.getString("topic");
    const guide = guides.find(item => item.value === topic);
    const embed = new EmbedBuilder().setColor(0xf4b942);
    if (guide) {
      embed.setTitle(guide.name)
        .setDescription(guide.steps.map((step, index) => `**${index + 1}.** ${step}`).join("\n\n"))
        .addFields({ name: "Good to know", value: guide.tip });
    } else {
      embed.setTitle("Relay help")
        .setDescription("Need support? Find the server’s ticket panel and choose a topic to open a private channel.");
      if (i.guildId && i.memberPermissions?.has(PermissionFlagsBits.ManageGuild)) {
        embed.addFields({ name: "Ticket setup for this server", value: ticketHint(store, i.guildId) });
      }
      embed.addFields({
        name: "Setting up Relay? Run /help and choose a topic",
        value: guides.map(item => `\`/help topic:${item.value}\` — ${item.name}`).join("\n"),
      });
    }
    const components = [];
    if (!guide || topic === "forums" || topic === "tickets") {
      embed.addFields({
        name: "Dashboard",
        value: store.dashboardUrl
          ? "Sign in with Discord and select your server. You need **Manage Server** or **Administrator**."
          : "Ask the bot host to configure PUBLIC_URL and DISCORD_CLIENT_SECRET for dashboard access.",
      });
      if (store.dashboardUrl && store.dashboardUrl.length <= 512) {
        components.push(new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel("Open dashboard").setURL(store.dashboardUrl),
        ));
      }
    }
    await i.editReply({ embeds: [embed], components });
  },
};
