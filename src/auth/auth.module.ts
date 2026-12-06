import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { PassportModule } from '@nestjs/passport';
import { ConfigModule, ConfigService } from '@nestjs/config';
import { AuthController } from './auth.controller';
import { AuthService } from './auth.service';
import { GoogleStrategy } from './strategies/google.strategy';
import { FacebookStrategy } from './strategies/facebook.strategy';
import { JwtStrategy } from './strategies/jwt.strategy';
import { LocalStrategy } from './strategies/local.strategy';
import { RolesGuard } from './guards/roles.guard';
import { PrismaModule } from '../prisma/prisma.module';
import { ZaloOAuthService } from './zalo-oauth.service';
import { AppleIdentityService } from './apple-identity.service';
import { MailModule } from '../mail/mail.module';

import { AuthTokensService } from './services/auth-tokens.service';
import { AuthPasswordService } from './services/auth-password.service';
import { AuthSocialService } from './services/auth-social.service';
import { SocialAvatarService } from './services/social-avatar.service';
import { CloudinaryModule } from '../cloudinary/cloudinary.module';
@Module({
  imports: [
    PrismaModule,
    MailModule,
    CloudinaryModule,
    PassportModule,
    ConfigModule,
    JwtModule.registerAsync({
      inject: [ConfigService],
      useFactory: (configService: ConfigService) => ({
        secret:
          configService.get<string>('auth.jwt.secret') || 'your-secret-key',
      }),
    }),
  ],
  controllers: [AuthController],
  providers: [
    AuthService,
    AuthTokensService,
    AuthPasswordService,
    AuthSocialService,
    SocialAvatarService,
    JwtStrategy,
    LocalStrategy,
    GoogleStrategy,
    FacebookStrategy,
    ZaloOAuthService,
    AppleIdentityService,
    RolesGuard,
  ],
  exports: [AuthService, RolesGuard],
})
export class AuthModule {}
