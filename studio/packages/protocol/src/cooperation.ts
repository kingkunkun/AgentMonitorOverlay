// This fork keeps existing bookmark data but disables the feature at every entry point.
export const BOOKMARKS_ENABLED: boolean = false;
export const PHONE_PASSWORD_MIN_LENGTH = 6;
export const PHONE_PASSWORD_MAX_LENGTH = 128;
export interface TransferRequest { id: string; taskId: string; peer: string; path: string; createdAt: string }
export interface PhoneAccount { name: string; enabled: boolean; forwardTeamInbox: boolean; devices: number }
/** Local WorkStudio summary of the team's existing unread state. No message text or credentials. */
export interface RelayAttention {
  connection: "connecting" | "online" | "offline";
  unread: number;
  target: `cowork:${string}` | `thread:${string}` | null;
}
export interface CooperationState {
  account: { name: string; server: string } | null;
  recentServers: string[];
  relayEnabled: boolean;
  relayAttention?: RelayAttention | null;
  remoteEnabled: boolean;
  syncOwnDevices: boolean;
  server: { running: boolean; lan: boolean; port: number | null; addresses: string[]; tailscaleAddress?: string; invite: string; error: string | null; accounts?: PhoneAccount[] };
  transfers: TransferRequest[];
}
export interface CooperationRoutes {
  "PUT /api/cooperation/own-devices": { req: { enabled: boolean }; res: CooperationState };
  "GET /api/cooperation": { req: never; res: CooperationState };
  "POST /api/cooperation/account": { req: { action: "login" | "register"; server: string; name: string; password: string; passphrase?: string }; res: CooperationState };
  "POST /api/cooperation/logout": { req: never; res: CooperationState };
  "POST /api/cooperation/off": { req: never; res: CooperationState };
  "PUT /api/cooperation/relay": { req: { enabled: boolean }; res: CooperationState };
  "PUT /api/cooperation/server": { req: { enabled: boolean; lan?: boolean }; res: CooperationState };
  "POST /api/cooperation/phone-accounts": { req: { name: string; password: string; forwardTeamInbox?: boolean }; res: CooperationState };
  "PATCH /api/cooperation/phone-accounts/:name": { req: { enabled?: boolean; password?: string; forwardTeamInbox?: boolean }; res: CooperationState };
  "DELETE /api/cooperation/phone-accounts/:name": { req: never; res: CooperationState };
  "POST /api/cooperation/transfers/:id": { req: { allow: boolean }; res: CooperationState };
}
