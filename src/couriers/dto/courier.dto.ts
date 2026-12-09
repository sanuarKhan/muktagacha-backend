import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';

// Keep in sync with the CourierProvider enum in prisma/schema.prisma
// (enum values do NOT propagate to @IsIn automatically).
export const COURIER_PROVIDER_VALUES = ['STEADFAST', 'PATHAO', 'REDX'] as const;
export type CourierProviderValue = (typeof COURIER_PROVIDER_VALUES)[number];

export const SHIPMENT_STATUS_VALUES = [
  'PENDING',
  'PICKED_UP',
  'IN_TRANSIT',
  'OUT_FOR_DELIVERY',
  'ON_HOLD',
  'DELIVERED',
  'PARTIAL_DELIVERED',
  'RETURNING',
  'RETURNED',
  'CANCELLED',
  'UNKNOWN',
] as const;

export class ConnectCourierDto {
  @IsIn(COURIER_PROVIDER_VALUES as unknown as string[])
  provider: CourierProviderValue;

  // Provider-specific fields (apiKey/secretKey, clientId/clientSecret/
  // username/password, apiToken). Validated by the provider adapter.
  @IsObject()
  credentials: Record<string, string>;

  @IsOptional()
  @IsString()
  @MaxLength(40)
  defaultStoreId?: string;

  // Use the courier's public test server (Pathao / RedX only).
  @IsOptional()
  @IsBoolean()
  sandbox?: boolean;
}

export class UpdateCourierAccountDto {
  @IsOptional()
  @IsString()
  @MaxLength(40)
  defaultStoreId?: string | null;

  @IsOptional()
  @IsBoolean()
  isActive?: boolean;
}

export class CreateShipmentDto {
  @IsIn(COURIER_PROVIDER_VALUES as unknown as string[])
  provider: CourierProviderValue;

  @IsString()
  @MaxLength(100)
  recipientName: string;

  @IsString()
  @MaxLength(20)
  recipientPhone: string;

  @IsString()
  @MaxLength(250)
  recipientAddress: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(500000)
  codAmount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0.1)
  @Max(50)
  weightKg?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1000)
  itemQuantity?: number;

  @IsOptional()
  @IsString()
  @MaxLength(250)
  itemDescription?: string;

  @IsOptional()
  @IsString()
  @MaxLength(250)
  note?: string;

  // Pathao
  @IsOptional()
  @IsString()
  @MaxLength(40)
  storeId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  cityId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  zoneId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  areaId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  cityName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  zoneName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  areaName?: string;

  // RedX
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  deliveryAreaId?: number;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  deliveryAreaName?: string;
}

export class QuoteDto {
  @IsIn(COURIER_PROVIDER_VALUES as unknown as string[])
  provider: CourierProviderValue;

  @IsOptional()
  @IsString()
  storeId?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  cityId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  zoneId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  weightKg?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  codAmount?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  deliveryAreaId?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  pickupAreaId?: number;
}

export class CancelShipmentDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  reason?: string;
}
