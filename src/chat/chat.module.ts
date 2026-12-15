import { Module } from '@nestjs/common';
import { UserSuggestionsService } from '../users/services/user-suggestions.service';
import { FeatureFlagsModule } from '../feature-flags/feature-flags.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { PrismaModule } from '../prisma/prisma.module';
import { ChatController } from './chat.controller';
import { ChatMessageNotifierService } from './chat-message-notifier.service';
import { ChatService } from './chat.service';
import { StreamChatService } from './stream-chat.service';
import { StreamWebhookController } from './stream-webhook.controller';

@Module({
  imports: [PrismaModule, FeatureFlagsModule, NotificationsModule],
  controllers: [ChatController, StreamWebhookController],
  // UserSuggestionsService only needs Prisma; provided here rather than
  // importing UsersModule, which already imports this module.
  providers: [
    ChatService,
    ChatMessageNotifierService,
    StreamChatService,
    UserSuggestionsService,
  ],
  exports: [ChatService, StreamChatService],
})
export class ChatModule {}
