/** The signed-in user, as the app's identity resolver sees them. IDs are strings (≤ 64 chars). */
export interface ChatUser {
  id: string;
  name?: string;
  avatar_url?: string | null;
}

/** Who is acting and in which tenant. `tenant` undefined = the app has no tenant resolver. */
export interface ChatContext {
  user: ChatUser;
  tenant?: string | null;
}

export type Role = 'owner' | 'admin' | 'member';
export type ConversationType = 'direct' | 'group';

export interface ConversationRow {
  id: string;
  tenant_id: string | null;
  type: ConversationType;
  direct_key: string | null;
  title: string | null;
  visibility: 'private' | 'public';
  metadata: Record<string, unknown> | null;
  last_seq: number;
  rev: number;
  last_message_at: string | null;
  created_by: string | null;
  created_at: string;
  updated_at: string;
}

export interface MemberRow {
  conversation_id: string;
  user_id: string;
  role: Role;
  last_read_seq: number;
  muted_until: string | null;
  archived_at: string | null;
  joined_at: string;
  left_at: string | null;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  seq: number;
  rev: number;
  sender_id: string | null;
  kind: 'text' | 'system';
  text: string;
  metadata: Record<string, unknown> | null;
  reply_to_seq: number | null;
  forwarded_from: { conversation_id: string; seq: number } | null;
  client_id: string | null;
  edited_at: string | null;
  deleted_at: string | null;
  created_at: string;
}

export interface ReactionRow {
  message_id: string;
  user_id: string;
  emoji: string;
  created_at: string;
}

export interface OutboxHint {
  channel: string;
  event: string;
  /** Hint only: seq, rev, user IDs. Never message text, names or attachments. */
  payload: Record<string, unknown>;
}

export interface OutboxRow extends OutboxHint {
  id: number;
  attempts: number;
  available_at: string;
  claimed_until: string | null;
  published_at: string | null;
  dead_at: string | null;
  last_error: string | null;
  created_at: string;
}

/** JSON shapes of spec/openapi.yaml. */
export interface MessageJson {
  id: string;
  seq: number;
  rev: number;
  sender: string | null;
  name?: string;
  kind: 'text' | 'system';
  text: string;
  metadata: Record<string, unknown> | null;
  reply_to: number | null;
  forwarded_from?: { conversation_id: string; seq: number } | null;
  client_id: string | null;
  reactions: Record<string, string[]>;
  created_at: string;
  edited_at: string | null;
  deleted_at: string | null;
}

export interface MemberJson {
  user_id: string;
  role: Role;
  name?: string;
  last_read_seq: number;
  joined_at: string;
}

export interface ConversationJson {
  id: string;
  type: ConversationType;
  title: string | null;
  visibility: 'private' | 'public';
  metadata: Record<string, unknown> | null;
  last_seq: number;
  rev: number;
  unread: number;
  last_read_seq: number;
  last_message_at: string | null;
  muted: boolean;
  archived: boolean;
  role: Role;
  channel: string;
  members?: MemberJson[];
}
