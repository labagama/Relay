import { v3Repositories } from "./v3.js";
import type Database from "better-sqlite3";

import { seedDefaultType } from "./index.js";
import { ticketTypeRepository } from "./ticketTypes.js";
import { panelRepository } from "./panels.js";
import { sessionRepository } from "./sessions.js";

export interface GuildSettings {
  guild_id: string;
  ticket_category_id: string | null;
  ticket_log_channel_id: string | null;
  staff_role_id: string | null;
  dm_transcript_to_opener: 0 | 1;
  sla_alert_minutes: number;
  inactivity_warn_hours: number;
  inactivity_close_hours: number;
}

export interface Ticket {
  id: number;
  guild_id: string;
  channel_id: string;
  opener_id: string;
  claimed_by: string | null;
  priority: "Low" | "Normal" | "High" | "Urgent";
  owner_version: number;
  owner_sync_pending: number;
  status: "open" | "closed";
  created_at: number;
  closed_at: number | null;
  channel_delete_at: number | null;
  channel_deleted: number;
  type_removed: number;
  ticket_type_id: number | null;
  transcript_token: string | null;
  close_reason: string | null;
  closed_by: string | null;
  form_answers_json: string;
  first_responder_id: string | null;
  sla_target_minutes: number | null;
  first_response_at: string | null;
  last_message_at: string | null;
  last_opener_message_at: string | null;
  last_staff_message_at: string | null;
  sla_alerted_at: string | null;
  inactivity_warned_at: string | null;
}

export interface StatusMonitor {
  guild_id: string;
  channel_id: string;
  message_id: string;
  server_address: string;
  display_name: string | null;
  last_payload_hash: string | null;
}

export function createRepositories(db: Database.Database) {
  const getSettings = db.prepare<[string], GuildSettings>(
    "SELECT * FROM guild_settings WHERE guild_id = ?",
  );
  type OptionalSettings = "dm_transcript_to_opener" | "sla_alert_minutes" | "inactivity_warn_hours" | "inactivity_close_hours";
  type SettingsInput = Omit<GuildSettings, OptionalSettings> & Partial<Pick<GuildSettings, OptionalSettings>>;
  const saveSettings = db.prepare(`
    INSERT INTO guild_settings (guild_id, ticket_category_id, ticket_log_channel_id, staff_role_id, dm_transcript_to_opener,
      sla_alert_minutes, inactivity_warn_hours, inactivity_close_hours)
    VALUES (@guild_id, @ticket_category_id, @ticket_log_channel_id, @staff_role_id, COALESCE(@dm_transcript_to_opener, 0),
      COALESCE(@sla_alert_minutes, 0), COALESCE(@inactivity_warn_hours, 0), COALESCE(@inactivity_close_hours, 0))
    ON CONFLICT(guild_id) DO UPDATE SET
      ticket_category_id = excluded.ticket_category_id,
      ticket_log_channel_id = excluded.ticket_log_channel_id,
      staff_role_id = excluded.staff_role_id,
      dm_transcript_to_opener = COALESCE(@dm_transcript_to_opener, guild_settings.dm_transcript_to_opener),
      sla_alert_minutes = COALESCE(@sla_alert_minutes, guild_settings.sla_alert_minutes),
      inactivity_warn_hours = COALESCE(@inactivity_warn_hours, guild_settings.inactivity_warn_hours),
      inactivity_close_hours = COALESCE(@inactivity_close_hours, guild_settings.inactivity_close_hours)
  `);

  const seed = db.prepare(seedDefaultType + " AND settings.guild_id = ?");
  const configure = db.transaction((settings: SettingsInput) => {
    saveSettings.run({ dm_transcript_to_opener: null, sla_alert_minutes: null,
      inactivity_warn_hours: null, inactivity_close_hours: null, ...settings });
    seed.run(settings.guild_id);
  });

  const createTicket = db.prepare<[string, string, string, string], Ticket>(`
    INSERT INTO tickets (guild_id, channel_id, opener_id, sla_target_minutes)
    VALUES (?, ?, ?, COALESCE((SELECT sla_alert_minutes FROM guild_settings WHERE guild_id=?),0)) RETURNING *
  `);
  const getTicket = db.prepare<[string], Ticket>("SELECT * FROM tickets WHERE channel_id = ?");
  const findOpen = db.prepare<[string, string], Ticket>(`
    SELECT * FROM tickets WHERE guild_id = ? AND opener_id = ? AND status = 'open'
  `);
  const v3 = v3Repositories(db);
  const setOwner = db.prepare(`
    UPDATE tickets SET claimed_by=?, owner_version=owner_version+1, owner_sync_pending=1
    WHERE guild_id=? AND id=? AND status='open' AND owner_version=? AND claimed_by IS ?
  `);
  const logOwner = db.prepare(`
    INSERT INTO ticket_ownership_events (guild_id,ticket_id,version,actor_id,previous_owner,new_owner)
    VALUES (?,?,?,?,?,?)
  `);
  const synced = db.prepare(`
    UPDATE tickets SET owner_sync_pending=0 WHERE guild_id=? AND id=? AND owner_version=?
  `);
  const changeOwner = db.transaction((ticket: Ticket, actor: { id: string; tag: string },
    owner: string | null, summary?: string | null, mentions: string[] = []) => {
    const { guild_id, id, owner_version, claimed_by } = ticket;
    if (owner === claimed_by || !setOwner.run(owner, guild_id, id, owner_version, claimed_by).changes) return;
    logOwner.run(guild_id, id, owner_version + 1, actor.id, claimed_by, owner);
    const note = summary ? v3.ticketNotes.add({ guild_id, ticket_id: id, author_id: actor.id,
      author_name: actor.tag, content: summary }, mentions, true) : undefined;
    return { note, version: owner_version + 1 };
  });
  const closeTicket = db.prepare<[string | null, string | null, string]>(`
    UPDATE tickets SET status = 'closed', closed_at = unixepoch(), close_reason = ?, closed_by = ?
    WHERE channel_id = ? AND status = 'open'
  `);
  const pendingDeletes = db.prepare<[], Pick<Ticket, "id" | "guild_id" | "channel_id">>(`
    SELECT id, guild_id, channel_id FROM tickets
    WHERE status='closed' AND transcript_token IS NOT NULL AND channel_delete_at <= unixepoch()
  `);
  const channelDeleted = db.prepare<[number]>(`
    UPDATE tickets SET channel_delete_at=NULL, channel_deleted=1 WHERE id=? AND status='closed'
  `);

  const active = db.prepare<[], Ticket>("SELECT * FROM tickets WHERE status='open'");
  const activity = db.prepare<{ guild: string; channel: string; author: string; at: string; staff: number }>(`
    UPDATE tickets SET
      last_message_at=CASE WHEN julianday(last_message_at)>julianday(@at) THEN last_message_at ELSE @at END,
      last_opener_message_at=CASE WHEN (@staff OR opener_id<>@author) OR julianday(last_opener_message_at)>julianday(@at)
        THEN last_opener_message_at ELSE @at END,
      inactivity_warned_at=CASE WHEN (NOT @staff AND opener_id=@author) AND julianday(@at)>=julianday(inactivity_warned_at)
        THEN NULL ELSE inactivity_warned_at END,
      last_staff_message_at=CASE WHEN (NOT @staff AND opener_id=@author) OR julianday(last_staff_message_at)>julianday(@at)
        THEN last_staff_message_at ELSE @at END,
      first_responder_id=CASE WHEN first_response_at IS NULL AND (@staff OR opener_id<>@author)
        THEN @author ELSE first_responder_id END,
      first_response_at=CASE WHEN (@staff OR opener_id<>@author) THEN COALESCE(first_response_at,@at) ELSE first_response_at END
    WHERE guild_id=@guild AND channel_id=@channel AND status='open'
  `);
  const keep = db.prepare<[string, number]>(`
    UPDATE tickets SET inactivity_warned_at=NULL, last_opener_message_at=?
    WHERE id=? AND status='open' AND inactivity_warned_at IS NOT NULL
  `);
  const alert = db.prepare<[string, number]>(`
    UPDATE tickets SET sla_alerted_at=? WHERE id=? AND status='open'
      AND first_response_at IS NULL AND sla_alerted_at IS NULL
  `);
  const warn = db.prepare<[string, number, string | null]>(`
    UPDATE tickets SET inactivity_warned_at=? WHERE id=? AND status='open'
      AND inactivity_warned_at IS NULL AND last_opener_message_at IS ?
  `);

  const getMonitor = db.prepare<[string], StatusMonitor>(
    "SELECT * FROM status_monitors WHERE guild_id = ?",
  );
  const listMonitors = db.prepare<[], StatusMonitor>("SELECT * FROM status_monitors");
  const saveMonitor = db.prepare<StatusMonitor>(`
    INSERT INTO status_monitors
      (guild_id, channel_id, message_id, server_address, display_name, last_payload_hash)
    VALUES (@guild_id, @channel_id, @message_id, @server_address, @display_name, @last_payload_hash)
    ON CONFLICT(guild_id) DO UPDATE SET
      channel_id = excluded.channel_id,
      message_id = excluded.message_id,
      server_address = excluded.server_address,
      display_name = excluded.display_name,
      last_payload_hash = excluded.last_payload_hash
  `);
  const deleteMonitor = db.prepare<[string]>("DELETE FROM status_monitors WHERE guild_id = ?");

  return {
    ...v3,
    ticketTypes: ticketTypeRepository(db),
    ticketPanels: panelRepository(db),
    webSessions: sessionRepository(db),
    settings: {
      get: (guildId: string) => getSettings.get(guildId),
      upsert: configure,
    },
    tickets: {
      active: () => active.all(),
      recordMessage: (guild: string, channel: string, author: string, at: string, staff = false) =>
        activity.run({ guild, channel, author, at, staff: Number(staff) }),
      markAlert: (id: number, at: string) => alert.run(at, id),
      markWarning: (ticket: Ticket, at: string) => warn.run(at, ticket.id, ticket.last_opener_message_at),
      keepOpen: (id: number, at: string) => keep.run(at, id).changes === 1,
      create: (guildId: string, channelId: string, openerId: string) =>
        createTicket.get(guildId, channelId, openerId, guildId)!,
      get: (channelId: string) => getTicket.get(channelId),
      findOpen: (guildId: string, openerId: string) => findOpen.get(guildId, openerId),
      changeOwner,
      ownerSynced: (ticket: Ticket, version: number) => synced.run(ticket.guild_id, ticket.id, version),
      claim(channelId: string, staffId: string) {
        const ticket = getTicket.get(channelId);
        return !!ticket && !ticket.claimed_by && !!changeOwner(ticket, { id: staffId, tag: staffId }, staffId);
      },
      close: (channelId: string, reason: string | null = null, closer: string | null = null) =>
        closeTicket.run(reason, closer, channelId).changes === 1,
      pendingDeletes: () => pendingDeletes.all(),
      channelDeleted: (id: number) => channelDeleted.run(id),
    },
    monitors: {
      get: (guildId: string) => getMonitor.get(guildId),
      list: () => listMonitors.all(),
      upsert: (monitor: StatusMonitor) => saveMonitor.run(monitor),
      remove: (guildId: string) => deleteMonitor.run(guildId).changes === 1,
    },
  };
}
