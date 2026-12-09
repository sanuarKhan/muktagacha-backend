import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { AppController } from './app.controller.js';
import { AppService } from './app.service.js';
import { AuthModule } from './auth/auth.module.js';
import { UsersModule } from './users/users.module.js';
import { OrganizationsModule } from './organizations/organizations.module.js';
import { ProductsModule } from './products/products.module.js';
import { CategoriesModule } from './categories/categories.module.js';
import { OrdersModule } from './orders/orders.module.js';
import { NotificationsModule } from './notifications/notifications.module.js';
import { PrismaModule } from './prisma/prisma.module.js';
import { AdminModule } from './admin/admin.module.js';
import { CryptoModule } from './crypto/crypto.module.js';
import { CloudinaryModule } from './cloudinary/cloudinary.module.js';
import { MarketingModule } from './marketing/marketing.module.js';
import { RidersModule } from './riders/riders.module.js';
import { ChatModule } from './chat/chat.module.js';
import { ServiceRequestsModule } from './service-requests/service-requests.module.js';
import { ReviewsModule } from './reviews/reviews.module.js';
import { WalletsModule } from './wallets/wallets.module.js';
import { BookingsModule } from './bookings/bookings.module.js';
import { CouriersModule } from './couriers/couriers.module.js';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    CryptoModule,
    AuthModule,
    UsersModule,
    OrganizationsModule,
    ProductsModule,
    CategoriesModule,
    OrdersModule,
    NotificationsModule,
    PrismaModule,
    AdminModule,
    CloudinaryModule,
    MarketingModule,
    RidersModule,
    ChatModule,
    ServiceRequestsModule,
    ReviewsModule,
    WalletsModule,
    BookingsModule,
    CouriersModule,
  ],
  controllers: [AppController],
  providers: [AppService],
})
export class AppModule {}
