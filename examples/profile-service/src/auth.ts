import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';

export const TokenRequestSchema = z.object({ identityId: z.string().trim().min(1).max(255) });
export const JWT_ISSUER = 'etchd-profile-service';
export const JWT_AUDIENCE = 'etchd-profile-api';
export const TOKEN_LIFETIME_SECONDS = 3600;

export function createJwtAuth(secret?: string) {
  const key = secret === undefined
    ? crypto.getRandomValues(new Uint8Array(32)) : new TextEncoder().encode(secret);
  if (key.byteLength < 32) throw new Error('JWT_SECRET must contain at least 32 bytes');

  return {
    async mint(identityId: string) {
      const accessToken = await new SignJWT({})
        .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
        .setSubject(identityId)
        .setIssuer(JWT_ISSUER)
        .setAudience(JWT_AUDIENCE)
        .setIssuedAt()
        .setExpirationTime(`${TOKEN_LIFETIME_SECONDS}s`)
        .sign(key);
      return { access_token: accessToken, token_type: 'Bearer', expires_in: TOKEN_LIFETIME_SECONDS };
    },
    async authenticate(request: Request): Promise<string | null> {
      const match = /^Bearer ([^\s]+)$/i.exec(request.headers.get('Authorization') ?? '');
      if (!match) return null;
      try {
        const { payload } = await jwtVerify(match[1], key, {
          algorithms: ['HS256'], issuer: JWT_ISSUER, audience: JWT_AUDIENCE,
          typ: 'JWT', requiredClaims: ['sub', 'iat', 'exp'],
        });
        const subject = TokenRequestSchema.shape.identityId.safeParse(payload.sub);
        return subject.success && subject.data === payload.sub ? subject.data : null;
      } catch {
        return null;
      }
    },
  };
}
