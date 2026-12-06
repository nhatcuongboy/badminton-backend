import {
  Injectable,
  UnauthorizedException,
  BadRequestException,
  Logger,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { createRemoteJWKSet, jwtVerify } from 'jose';
import { PrismaService } from '../../prisma/prisma.service';
import { AuthTokensService } from './auth-tokens.service';
import { SocialAvatarService } from './social-avatar.service';
import { GoogleProfile, IZaloProfile, IFacebookProfile } from '../auth.types';

/** Social sign-in: find-or-create users for Google (incl. One Tap), Zalo, Apple and Facebook. */
@Injectable()
export class AuthSocialService {
  private readonly logger = new Logger(AuthSocialService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly configService: ConfigService,
    private readonly tokens: AuthTokensService,
    private readonly socialAvatar: SocialAvatarService
  ) {}

  /**
   * Find or create a user from Google OAuth profile
   */
  async findOrCreateGoogleUser(profile: GoogleProfile) {
    // Try to find existing user by email
    let user = await this.prisma.user.findUnique({
      where: { email: profile.email },
    });

    if (user) {
      // Update user's image if they don't have one
      if (this.socialAvatar.shouldReplace(user.image, profile.image)) {
        const avatar = await this.socialAvatar.toDurableAvatar(profile.image);
        if (avatar) {
          user = await this.prisma.user.update({
            where: { id: user.id },
            data: avatar,
          });
        }
      }
      return user;
    }

    // Create new user
    user = await this.prisma.user.create({
      data: {
        email: profile.email,
        name: profile.name,
        ...(await this.socialAvatar.toDurableAvatar(profile.image)),
        role: 'PLAYER',
        emailVerified: new Date(), // Google emails are verified
      },
    });

    return user;
  }

  /**
   * Verify Google One Tap ID Token and login/register user
   */
  async verifyGoogleOneTap(idToken: string) {
    try {
      const JWKS = createRemoteJWKSet(
        new URL('https://www.googleapis.com/oauth2/v3/certs')
      );

      // Google ID tokens always have `aud` = the OAuth client ID.
      // jose v5+ requires `audience` to be supplied when the token contains
      // an `aud` claim, otherwise it throws JWTClaimValidationFailed.
      const clientId = this.configService.get<string>('auth.google.clientId');
      if (!clientId) {
        throw new BadRequestException(
          'GOOGLE_CLIENT_ID is not configured on the server'
        );
      }

      const { payload } = await jwtVerify(idToken, JWKS, {
        issuer: ['https://accounts.google.com', 'accounts.google.com'],
        audience: clientId,
      });

      const email = payload.email as string;
      const googleId = payload.sub as string;
      const name = (payload.name as string) || null;
      const image = (payload.picture as string) || null;

      if (!email) {
        throw new BadRequestException(
          'Google ID token does not contain an email'
        );
      }

      const user = await this.findOrCreateGoogleUser({
        googleId,
        email,
        name: name || '',
        image: image || undefined,
      });

      const tokenData = await this.tokens.generateTokenForUser({
        id: user.id,
        email: user.email,
        role: user.role,
      });

      // Audit: user logged in via Google One Tap
      this.tokens.logLogin(user, 'google');

      return {
        ...tokenData,
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          role: user.role,
          image: user.image,
        },
      };
    } catch (error) {
      if (
        error instanceof BadRequestException ||
        error instanceof UnauthorizedException
      ) {
        throw error;
      }
      this.logger.error('Google One Tap verification error:', error);
      throw new UnauthorizedException('Invalid Google ID token');
    }
  }

  /**
   * Find or create a user from Zalo OAuth profile
   */
  async findOrCreateZaloUser(profile: IZaloProfile) {
    const existingAccount = await this.prisma.account.findUnique({
      where: {
        provider_providerAccountId: {
          provider: 'zalo',
          providerAccountId: profile.zaloId,
        },
      },
      include: {
        user: true,
      },
    });

    if (existingAccount?.user) {
      // Update user info if new data is available
      const updateData: {
        image?: string;
        imagePublicId?: string;
        phone?: string;
      } = {};
      if (
        this.socialAvatar.shouldReplace(
          existingAccount.user.image,
          profile.image
        )
      ) {
        const avatar = await this.socialAvatar.toDurableAvatar(profile.image);
        if (avatar) Object.assign(updateData, avatar);
      }
      if (!existingAccount.user.phone && profile.phone) {
        updateData.phone = profile.phone;
      }

      if (Object.keys(updateData).length > 0) {
        return this.prisma.user.update({
          where: { id: existingAccount.user.id },
          data: updateData,
        });
      }
      return existingAccount.user;
    }

    // Use Zalo email if provided, otherwise generate fallback email
    const email = profile.email || `zalo_${profile.zaloId}@zalo.vmito.local`;

    let user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      user = await this.prisma.user.create({
        data: {
          email,
          name: profile.name,
          ...(await this.socialAvatar.toDurableAvatar(profile.image)),
          phone: profile.phone,
          role: 'PLAYER',
          emailVerified: new Date(),
        },
      });
    }

    await this.prisma.account.upsert({
      where: {
        provider_providerAccountId: {
          provider: 'zalo',
          providerAccountId: profile.zaloId,
        },
      },
      create: {
        userId: user.id,
        type: 'oauth',
        provider: 'zalo',
        providerAccountId: profile.zaloId,
      },
      update: {
        userId: user.id,
      },
    });

    return user;
  }

  /**
   * Find or create a user from Facebook OAuth profile
   *
   * Facebook (like Zalo) may not always return an email — users can deny the
   * email permission or have a phone-only account. So we link accounts via the
   * Account table (provider = 'facebook') and fall back to a generated email
   * when Facebook doesn't provide one.
   */
  /**
   * Find or create the user behind a verified Apple identity.
   *
   * Keyed on Apple's `sub` via the `accounts` table, **not** on email. Apple
   * lets a user hide their address behind a private relay, and that relay can
   * change; email is therefore not a stable identity. `sub` is stable for the
   * lifetime of the account against our team id.
   *
   * Two consequences worth knowing:
   * - the display name arrives only on the **first** authorization, so it is
   *   persisted the moment it appears and never overwritten afterwards;
   * - a user who already signed up with the same real address gets that
   *   account linked rather than a duplicate, but only when Apple actually
   *   discloses the address (not a relay).
   */
  async findOrCreateAppleUser(identity: {
    appleUserId: string;
    email?: string;
    emailVerified: boolean;
    isPrivateRelay: boolean;
    givenName?: string;
    familyName?: string;
  }) {
    const existingAccount = await this.prisma.account.findUnique({
      where: {
        provider_providerAccountId: {
          provider: 'apple',
          providerAccountId: identity.appleUserId,
        },
      },
      include: { user: true },
    });

    if (existingAccount?.user) {
      const user = existingAccount.user;
      const displayName = this.buildAppleName(identity);

      // Backfill a name only if we never got one. Apple will not send it
      // again, so a placeholder must not overwrite a real name later.
      if (displayName && this.isPlaceholderName(user.name)) {
        return this.prisma.user.update({
          where: { id: user.id },
          data: { name: displayName },
        });
      }
      return user;
    }

    // A real (non-relay) address may already belong to an account created by
    // email or by another provider. Link rather than duplicate.
    const linkable =
      identity.email && !identity.isPrivateRelay
        ? await this.prisma.user.findUnique({
            where: { email: identity.email },
          })
        : null;

    const user =
      linkable ??
      (await this.prisma.user.create({
        data: {
          // Apple may withhold the address entirely on a repeat authorization
          // from a new device. A synthetic, non-routable address keeps the
          // unique constraint satisfiable without pretending to be reachable.
          email:
            identity.email ?? `apple_${identity.appleUserId}@users.vmito.local`,
          name: this.buildAppleName(identity) ?? 'Người dùng Apple',
          role: 'PLAYER',
          emailVerified: identity.emailVerified ? new Date() : null,
        },
      }));

    await this.prisma.account.create({
      data: {
        userId: user.id,
        type: 'oauth',
        provider: 'apple',
        providerAccountId: identity.appleUserId,
      },
    });

    return user;
  }

  private buildAppleName(identity: {
    givenName?: string;
    familyName?: string;
  }): string | null {
    const name = [identity.givenName, identity.familyName]
      .filter((part) => part && part.trim().length > 0)
      .join(' ')
      .trim();
    return name.length > 0 ? name : null;
  }

  private isPlaceholderName(name: string | null): boolean {
    return !name || name.trim().length === 0 || name === 'Người dùng Apple';
  }

  async findOrCreateFacebookUser(profile: IFacebookProfile) {
    const existingAccount = await this.prisma.account.findUnique({
      where: {
        provider_providerAccountId: {
          provider: 'facebook',
          providerAccountId: profile.facebookId,
        },
      },
      include: {
        user: true,
      },
    });

    if (existingAccount?.user) {
      // Fill a missing image, or replace a stored fbcdn URL (it expires)
      if (
        this.socialAvatar.shouldReplace(
          existingAccount.user.image,
          profile.image
        )
      ) {
        const avatar = await this.socialAvatar.toDurableAvatar(profile.image);
        if (avatar) {
          return this.prisma.user.update({
            where: { id: existingAccount.user.id },
            data: avatar,
          });
        }
      }
      return existingAccount.user;
    }

    // Use Facebook email if provided, otherwise generate a fallback email
    const email =
      profile.email || `facebook_${profile.facebookId}@facebook.vmito.local`;

    let user = await this.prisma.user.findUnique({
      where: { email },
    });

    if (!user) {
      user = await this.prisma.user.create({
        data: {
          email,
          name: profile.name,
          ...(await this.socialAvatar.toDurableAvatar(profile.image)),
          role: 'PLAYER',
          emailVerified: new Date(),
        },
      });
    }

    await this.prisma.account.upsert({
      where: {
        provider_providerAccountId: {
          provider: 'facebook',
          providerAccountId: profile.facebookId,
        },
      },
      create: {
        userId: user.id,
        type: 'oauth',
        provider: 'facebook',
        providerAccountId: profile.facebookId,
      },
      update: {
        userId: user.id,
      },
    });

    return user;
  }
}
