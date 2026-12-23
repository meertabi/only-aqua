# P2P Books Firestore Security Specification

## 1. Data Invariants

1. Every document under `/users/{userId}` belongs strictly to the authenticated user whose `request.auth.uid == userId` and whose email is verified (`request.auth.token.email_verified == true`).
2. PII (`email`) is isolated in `/users/{userId}/private/{docId}` and never stored in `/users/{userId}`.
3. Every subcollection write (`private`, `books`, `prefs`) verifies the parent `/users/{userId}` document exists (`Master Gate` using `exists()`).
4. Document IDs match `^[a-zA-Z0-9_\\-]+$` and are `<= 128` characters.
5. `createdAt` and owner fields (`uid`, `ownerId`, `bookHash`) are immutable after creation.
6. All writes enforce `request.time` for `createdAt` on create and `updatedAt` on create/update.
7. Every create checks both `hasAll(...)` and `hasOnly(...)` to block shadow fields; every update uses named actions with `affectedKeys().hasOnly(...)` and runs `isValid[Entity](incoming())` first.
8. Every `allow list` verifies `resource.data.ownerId == request.auth.uid` (no blanket `isSignedIn()` reads).

## 2. The "Dirty Dozen" Attack Payloads

1. **Cross-user profile read**: User B attempts `GET /users/userA`. Expected: `PERMISSION_DENIED`.
2. **Unverified email write**: Authenticated user with `email_verified: false` creates `/users/{uid}`. Expected: `PERMISSION_DENIED`.
3. **Shadow field on profile create**: `{ uid, displayName: "A", isAdmin: true, createdAt, updatedAt }`. Expected: `PERMISSION_DENIED`.
4. **UID spoofing on book create**: User A creates `/users/userA/books/h1` with `ownerId: "userB"`. Expected: `PERMISSION_DENIED`.
5. **Orphaned subcollection write**: Create `/users/userA/books/h1` before `/users/userA` exists. Expected: `PERMISSION_DENIED`.
6. **ID poisoning**: Create `/users/userA/books/<129 chars or spaces>`. Expected: `PERMISSION_DENIED`.
7. **Invalid book format enum**: `format: "exe"`. Expected: `PERMISSION_DENIED`.
8. **Out-of-range progress**: `progress: 1.5` or `progress: -0.1`. Expected: `PERMISSION_DENIED`.
9. **Oversized title string**: `title` of length `301` characters. Expected: `PERMISSION_DENIED`.
10. **Forged timestamp**: `updatedAt` set to a past timestamp instead of `request.time`. Expected: `PERMISSION_DENIED`.
11. **Immutable owner mutation**: Update `/users/userA/books/h1` changing `ownerId` or `createdAt`. Expected: `PERMISSION_DENIED`.
12. **Blanket list query**: User B runs `list` on `/users/userA/books` without owning `userA`. Expected: `PERMISSION_DENIED`.

## 3. Verification Runner

See `firestore.rules.test.ts` (and `src/lib/books/firestoreValidation.test.ts` for executable client-side validation parity tests via `npx --yes tsx --test`).
