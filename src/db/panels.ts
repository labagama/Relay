import type Database from "better-sqlite3";

export interface PanelAppearance {
  color?: string;
  footer?: string;
  thumbnail?: string;
  image?: string;
}

export interface TicketPanel {
  id: number;
  guild_id: string;
  channel_id: string;
  message_id: string;
  title: string;
  description: string;
  layout: "buttons" | "select";
  type_ids: number[];
  appearance?: PanelAppearance;
}

type Row = Omit<TicketPanel, "type_ids" | "appearance"> & { type_ids_json: string; appearance_json: string };

function decode({ type_ids_json, appearance_json, ...row }: Row): TicketPanel {
  return { ...row, appearance: JSON.parse(appearance_json), type_ids: JSON.parse(type_ids_json) };
}

export function panelRepository(db: Database.Database) {
  const insert = db.prepare<Omit<Row, "id">, Row>(`
    INSERT INTO ticket_panels (guild_id, channel_id, message_id, title, description, layout, type_ids_json, appearance_json)
    VALUES (@guild_id, @channel_id, @message_id, @title, @description, @layout, @type_ids_json, @appearance_json)
    RETURNING *
  `);
  const get = db.prepare<[string, number], Row>("SELECT * FROM ticket_panels WHERE guild_id = ? AND id = ?");
  const list = db.prepare<[string], Row>("SELECT * FROM ticket_panels WHERE guild_id = ? ORDER BY id");
  const update = db.prepare<Row>(`
    UPDATE ticket_panels SET channel_id = @channel_id, message_id = @message_id,
      title = @title, description = @description, layout = @layout, type_ids_json = @type_ids_json, appearance_json = @appearance_json
    WHERE guild_id = @guild_id AND id = @id
  `);
  const remove = db.prepare("DELETE FROM ticket_panels WHERE guild_id = ? AND id = ?");
  return {
    create: ({ type_ids, appearance = {}, ...panel }: Omit<TicketPanel, "id">) =>
      decode(insert.get({ ...panel, appearance_json: JSON.stringify(appearance), type_ids_json: JSON.stringify(type_ids) })!),
    get(guildId: string, id: number) {
      const row = get.get(guildId, id);
      return row && decode(row);
    },
    list: (guildId: string) => list.all(guildId).map(decode),
    update: ({ type_ids, appearance = {}, ...panel }: TicketPanel) =>
      update.run({ ...panel, appearance_json: JSON.stringify(appearance), type_ids_json: JSON.stringify(type_ids) }).changes === 1,
    remove: (guildId: string, id: number) => remove.run(guildId, id).changes === 1,
  };
}
