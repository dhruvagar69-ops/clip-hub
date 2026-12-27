import { z } from 'zod';

/** Wire protocol shared by the hub, the Windows app and the dashboard. Android mirrors these shapes. */
export const PROTOCOL_VERSION = 1;
export const DEFAULT_PORT = 8765;
export const MAX_CONTENT_BYTES = 500 * 1024; // the hub's HTTP body limit is 512 KB
export const MAX_NAME_LENGTH = 40;
/** The hub sends a heartbeat this often. A client that hears nothing for CLIENT_SILENCE_MS drops the socket and reconnects. */
export const HEARTBEAT_MS = 15_000;
export const CLIENT_SILENCE_MS = 45_000;

// ---- devices ----
export const MODES = ['SYNC', 'SEND_ONLY', 'RECEIVE_ONLY', 'DISABLED'] as const;
export const ModeSchema = z.enum(MODES);
export type Mode = z.infer<typeof ModeSchema>;

export const modeCaps = (mode: Mode) => ({
  canSend: mode === 'SYNC' || mode === 'SEND_ONLY',
  canReceive: mode === 'SYNC' || mode === 'RECEIVE_ONLY',
});

export const PLATFORMS = ['windows', 'android', 'linux', 'macos', 'ios', 'other'] as const;
export const PlatformSchema = z.enum(PLATFORMS);
export type Platform = z.infer<typeof PlatformSchema>;

export const DeviceInfoSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  platform: PlatformSchema,
  mode: ModeSchema,
  createdAt: z.string(),
  lastSeen: z.string(),
  online: z.boolean().optional(),
});
export type DeviceInfo = z.infer<typeof DeviceInfoSchema>;

// ---- clipboard items ----
export const ItemTypeSchema = z.enum(['text', 'url']);
export type ItemType = z.infer<typeof ItemTypeSchema>;

export const ItemSchema = z.object({
  id: z.string().uuid(),
  seq: z.number().int(), // changes every time the item is copied or re-copied; clients catch up with sinceSeq
  content: z.string(),
  type: ItemTypeSchema,
  size: z.number().int(),
  sourceDeviceId: z.string().uuid().nullable(),
  sourceDeviceName: z.string(),
  createdAt: z.string(),
  lastUsedAt: z.string(),
  pinned: z.boolean(),
});
export type Item = z.infer<typeof ItemSchema>;

// ---- requests ----
export const PairRequestSchema = z
  .object({
    name: z.string().trim().min(1).max(MAX_NAME_LENGTH),
    platform: PlatformSchema.default('other'),
    code: z.string().regex(/^\d{6}$/).optional(), // typed by hand (second laptop)
    token: z.string().min(16).max(128).optional(), // carried in the QR code (phone)
  })
  .refine((v) => (v.code === undefined) !== (v.token === undefined), { message: 'send either code or token' });
export type PairRequest = z.infer<typeof PairRequestSchema>;

export const PairResponseSchema = z.object({
  protocol: z.number(),
  hubId: z.string(),
  hubName: z.string(),
  deviceId: z.string().uuid(),
  deviceToken: z.string(),
  mode: ModeSchema,
});
export type PairResponse = z.infer<typeof PairResponseSchema>;

export const CreateItemRequestSchema = z.object({
  content: z.string().min(1),
  queuedMs: z.number().int().min(0).max(86_400_000).optional(), // how long the copy waited to be sent
});
export const CreateItemResponseSchema = z.object({
  item: ItemSchema,
  /** created: new text. bumped: old text copied again, moved to the top. duplicate: already the latest item,
   *  filed: a queued copy older than the latest, added to history only. */
  status: z.enum(['created', 'bumped', 'duplicate', 'filed']),
});
export type CreateItemResponse = z.infer<typeof CreateItemResponseSchema>;

export const ListItemsResponseSchema = z.object({ items: z.array(ItemSchema), seq: z.number().int() });
export type ListItemsResponse = z.infer<typeof ListItemsResponseSchema>;

export const UpdateItemRequestSchema = z.object({ pinned: z.boolean() });

export const ListQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0),
  q: z.string().max(200).optional(),
  pinned: z.enum(['true', 'false']).optional().transform((v) => (v === undefined ? undefined : v === 'true')),
  /** Catch-up mode: everything with seq greater than this, oldest first. */
  sinceSeq: z.coerce.number().int().min(0).optional(),
});
export type ListQuery = z.infer<typeof ListQuerySchema>;

export const AdminPairingResponseSchema = z.object({
  code: z.string(),
  token: z.string(),
  expiresAt: z.string(),
  addresses: z.array(z.string()),
  links: z.array(z.string()), // cliphub://pair?... one per LAN address, for agents and apps
  webLinks: z.array(z.string()), // http://.../#pair=... the same, for a phone browser
  qr: z.array(z.string()), // PNG data URLs of webLinks
});
export type AdminPairingResponse = z.infer<typeof AdminPairingResponseSchema>;

// ---- WebSocket events (hub to client) ----
export const ServerEventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), hubId: z.string(), seq: z.number().int() }),
  z.object({ type: z.literal('item'), item: ItemSchema, status: z.enum(['created', 'bumped']) }),
  z.object({ type: z.literal('item.updated'), item: ItemSchema }),
  z.object({ type: z.literal('item.deleted'), id: z.string().uuid() }),
  z.object({ type: z.literal('resync') }), // many items changed: refetch the recent list
  /** Proves the hub is alive and carries the newest seq, so a client that missed an event notices and catches up. */
  z.object({ type: z.literal('heartbeat'), seq: z.number().int() }),
]);
export type ServerEvent = z.infer<typeof ServerEventSchema>;

export const errorBody = (code: string, message: string) => ({ error: { code, message } });
