import type Database from "better-sqlite3";

export interface FormQuestion {
  label: string;
  placeholder?: string;
  required?: boolean;
  style?: "short" | "paragraph";
}

export interface TicketType {
  id: number;
  guild_id: string;
  name: string;
  slug: string;
  description: string | null;
  emoji: string | null;
  button_style: "Primary" | "Secondary" | "Success" | "Danger";
  category_id: string | null;
  staff_role_id: string | null;
  welcome_message: string | null;
  allow_opener_close: 0 | 1;
  form_questions: FormQuestion[];
  sort_order: number;
}

type Row = Omit<TicketType, "form_questions"> & { form_questions_json: string };
type NewType = Omit<TicketType, "id">;

function decode({ form_questions_json, ...row }: Row): TicketType {
  return { ...row, form_questions: JSON.parse(form_questions_json) };
}

function encode({ form_questions, ...fields }: NewType) {
  return { ...fields, form_questions_json: JSON.stringify(form_questions) };
}

export function ticketTypeRepository(db: Database.Database) {
  const insert = db.prepare<Omit<Row, "id">, Row>(`
    INSERT INTO ticket_types (guild_id, name, slug, description, emoji, button_style,
      category_id, staff_role_id, welcome_message, allow_opener_close, form_questions_json, sort_order)
    VALUES (@guild_id, @name, @slug, @description, @emoji, @button_style,
      @category_id, @staff_role_id, @welcome_message, @allow_opener_close, @form_questions_json, @sort_order)
    RETURNING *
  `);
  const get = db.prepare<[string, number], Row>("SELECT * FROM ticket_types WHERE guild_id = ? AND id = ?");
  const list = db.prepare<[string], Row>("SELECT * FROM ticket_types WHERE guild_id = ? ORDER BY sort_order, id");
  const update = db.prepare<Row>(`
    UPDATE ticket_types SET name = @name, slug = @slug, description = @description,
      emoji = @emoji, button_style = @button_style, category_id = @category_id,
      staff_role_id = @staff_role_id, welcome_message = @welcome_message,
      allow_opener_close = @allow_opener_close, form_questions_json = @form_questions_json,
      sort_order = @sort_order
    WHERE guild_id = @guild_id AND id = @id
  `);
  const remove = db.prepare("DELETE FROM ticket_types WHERE guild_id = ? AND id = ?");
  return {
    create: (type: NewType) => decode(insert.get(encode(type))!),
    get(guildId: string, id: number) {
      const row = get.get(guildId, id);
      return row && decode(row);
    },
    list: (guildId: string) => list.all(guildId).map(decode),
    update: ({ id, ...type }: TicketType) => update.run({ id, ...encode(type) }).changes === 1,
    remove: (guildId: string, id: number) => remove.run(guildId, id).changes === 1,
  };
}
