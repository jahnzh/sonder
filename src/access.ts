// What the signed-in account may do, for what the app shows. The server decides for itself (`mayGetMedia` in
// server/users.ts): a button shown by mistake is refused there.

/** Get (spec #964): every signed-in account gets a book's files; no switch and no per-account setting. */
export function mayGetMedia(user: { role: string } | null | undefined): boolean {
  return !!user;
}
