import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Param,
  Patch,
  Post,
  Query,
  Req,
  Res,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import { JwtAuthGuard } from '../auth/jwt-auth.guard.js';
import { RolesGuard } from '../auth/roles.guard.js';
import { Roles } from '../auth/roles.decorator.js';
import { Public } from '../auth/public.decorator.js';
import { CouriersService } from './couriers.service.js';
import {
  CancelShipmentDto,
  ConnectCourierDto,
  CreateShipmentDto,
  QuoteDto,
  UpdateCourierAccountDto,
} from './dto/courier.dto.js';
import {
  PATHAO_WEBHOOK_RESPONSE_HEADER,
  PATHAO_WEBHOOK_RESPONSE_VALUE,
} from './providers/pathao.provider.js';

@Controller('couriers')
@UseGuards(JwtAuthGuard, RolesGuard)
export class CouriersController {
  constructor(private couriers: CouriersService) {}

  private actor(req: any) {
    return { userId: req.user.userId, role: req.user.role };
  }

  @Get('providers')
  providers(@Req() req: any) {
    return this.couriers.getProviderInfo(this.actor(req));
  }

  // ---- shop courier accounts (vendor owns shop, or admin) ----------------
  @Get('organizations/:orgId/accounts')
  listAccounts(@Req() req: any, @Param('orgId') orgId: string) {
    return this.couriers.listAccounts(orgId, this.actor(req));
  }

  @Post('organizations/:orgId/accounts')
  connect(@Req() req: any, @Param('orgId') orgId: string, @Body() dto: ConnectCourierDto) {
    return this.couriers.connect(orgId, this.actor(req), dto);
  }

  @Post('organizations/:orgId/accounts/:provider/test')
  @HttpCode(200)
  test(@Req() req: any, @Param('orgId') orgId: string, @Param('provider') provider: string) {
    return this.couriers.testAccount(orgId, this.actor(req), provider.toUpperCase());
  }

  @Patch('organizations/:orgId/accounts/:provider')
  updateAccount(
    @Req() req: any,
    @Param('orgId') orgId: string,
    @Param('provider') provider: string,
    @Body() dto: UpdateCourierAccountDto,
  ) {
    return this.couriers.updateAccount(orgId, this.actor(req), provider.toUpperCase(), dto);
  }

  @Delete('organizations/:orgId/accounts/:provider')
  disconnect(@Req() req: any, @Param('orgId') orgId: string, @Param('provider') provider: string) {
    return this.couriers.disconnect(orgId, this.actor(req), provider.toUpperCase());
  }

  // Pathao stores/cities/zones/areas, RedX areas.
  @Get('organizations/:orgId/:provider/locations')
  locations(
    @Req() req: any,
    @Param('orgId') orgId: string,
    @Param('provider') provider: string,
    @Query() q: { kind: string; cityId?: string; zoneId?: string; postCode?: string; district?: string },
  ) {
    return this.couriers.locations(orgId, this.actor(req), provider.toUpperCase(), q);
  }

  @Post('organizations/:orgId/quote')
  @HttpCode(200)
  quote(@Req() req: any, @Param('orgId') orgId: string, @Body() dto: QuoteDto) {
    return this.couriers.quote(orgId, this.actor(req), dto);
  }

  // ---- shipments ----------------------------------------------------------
  @Get('orders/:orderId/prefill')
  prefill(@Req() req: any, @Param('orderId') orderId: string) {
    return this.couriers.prefill(orderId, this.actor(req));
  }

  // Vendor, admin, buyer or gift recipient (buyer gets a reduced view).
  @Get('orders/:orderId/shipments')
  listForOrder(@Req() req: any, @Param('orderId') orderId: string) {
    return this.couriers.listForOrder(orderId, this.actor(req));
  }

  @Post('orders/:orderId/shipments')
  createShipment(@Req() req: any, @Param('orderId') orderId: string, @Body() dto: CreateShipmentDto) {
    return this.couriers.createShipment(orderId, this.actor(req), dto);
  }

  @Post('shipments/:id/refresh')
  @HttpCode(200)
  refresh(@Req() req: any, @Param('id') id: string) {
    return this.couriers.refresh(id, this.actor(req));
  }

  @Post('shipments/:id/cancel')
  @HttpCode(200)
  cancel(@Req() req: any, @Param('id') id: string, @Body() dto: CancelShipmentDto) {
    return this.couriers.cancel(id, this.actor(req), dto.reason);
  }

  // ---- admin ----------------------------------------------------------------
  @Roles('ADMIN')
  @Get('admin/shipments')
  adminList(@Query() q: { provider?: string; status?: string; search?: string; page?: string }) {
    return this.couriers.adminList({ ...q, page: q.page ? Number(q.page) : 1 });
  }

  @Roles('ADMIN')
  @Post('admin/sync')
  @HttpCode(200)
  adminSync() {
    return this.couriers.syncActiveShipments(100);
  }

  // ---- public webhooks --------------------------------------------------------
  // Shops paste https://<api>/couriers/webhooks/<provider>/<their token>
  // into the courier panel. The secret may also arrive in the courier's own
  // header (Pathao X-PATHAO-Signature, Steadfast Authorization: Bearer) or
  // RedX's ?token=. Anything unauthenticated gets 401 and changes nothing.
  @Public()
  @Post('webhooks/:provider/:token')
  webhookWithToken(
    @Param('provider') provider: string,
    @Param('token') token: string,
    @Headers() headers: Record<string, string>,
    @Query('token') queryToken: string | undefined,
    @Body() body: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.webhook(provider, [token, ...this.headerSecrets(headers), queryToken], body, res);
  }

  @Public()
  @Post('webhooks/:provider')
  webhookNoToken(
    @Param('provider') provider: string,
    @Headers() headers: Record<string, string>,
    @Query('token') queryToken: string | undefined,
    @Body() body: any,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.webhook(provider, [...this.headerSecrets(headers), queryToken], body, res);
  }

  private headerSecrets(h: Record<string, string>) {
    return [h['x-pathao-signature'], h['authorization'], h['x-webhook-secret']];
  }

  private async webhook(provider: string, secrets: (string | undefined)[], body: any, res: Response) {
    const id = provider.toUpperCase();
    if (id === 'PATHAO') {
      // Pathao requires this header on every response (incl. its setup ping).
      res.setHeader(PATHAO_WEBHOOK_RESPONSE_HEADER, PATHAO_WEBHOOK_RESPONSE_VALUE);
    }
    const result = await this.couriers.handleWebhook(id, secrets, body);
    // Pathao expects 202 Accepted; others accept any 2xx.
    res.status(id === 'PATHAO' ? 202 : 200);
    return result;
  }
}
