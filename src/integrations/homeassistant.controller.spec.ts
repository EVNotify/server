import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import * as request from 'supertest';
import { AccountService } from '../account/account.service';
import { LogsService } from '../logs/logs.service';
import { PremiumService } from '../premium/premium.service';
import { HomeAssistantController } from './homeassistant.controller';

describe('Home Assistant endpoint (HTTP)', () => {
  let app: INestApplication;
  const token = 'a'.repeat(20);
  const accountService = { loginWithToken: jest.fn() };
  const logsService = { lastSync: jest.fn() };
  const premiumService = { getExpiryDate: jest.fn() };
  const sample = {
    socDisplay: 0,
    socBMS: 42,
    charging: false,
    dcBatteryPower: -7,
    latitude: 51,
    longitude: 7,
    altitude: 100,
    accuracy: 10,
    timestamp: '2026-12-15T12:00:00Z',
    updatedAt: new Date('2026-12-15T12:00:01Z'),
    akey: '123456',
    token: 'must-not-leak',
    unknownFutureField: true,
  };
  const get = (query = '') =>
    request(app.getHttpServer())
      .get(`/integrations/homeassistant/123456${query}`)
      .set('Authorization', `123456 ${token}`);

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [HomeAssistantController],
      providers: [
        { provide: AccountService, useValue: accountService },
        { provide: LogsService, useValue: logsService },
        { provide: PremiumService, useValue: premiumService },
      ],
    }).compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        transformOptions: {
          enableImplicitConversion: true,
        },
        disableErrorMessages: process.env.NODE_ENV === 'prod',
        whitelist: true,
      }),
    );
    await app.init();
  });
  beforeEach(() => {
    jest.resetAllMocks();
    accountService.loginWithToken.mockImplementation(async (akey, dto) => {
      if (dto.token !== token) throw new Error('Invalid credentials');
      return { akey };
    });
    logsService.lastSync.mockResolvedValue(sample);
    premiumService.getExpiryDate.mockResolvedValue(null);
  });
  afterAll(() => app.close());

  it('authenticates and returns only the free allowlist, preserving zero SOC', async () => {
    const response = await get('?includeLocation=true').expect(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toEqual({
      premium: false,
      premiumUntil: null,
      data: {
        soc: 0,
        timestamp: sample.timestamp,
        updatedAt: sample.updatedAt.toISOString(),
      },
    });
    expect(accountService.loginWithToken).toHaveBeenCalledWith('123456', {
      token,
    });
  });
  it('falls back to BMS and accepts accounts without uploads', async () => {
    logsService.lastSync.mockResolvedValueOnce({ socBMS: 0 });
    expect((await get().expect(200)).body.data).toEqual({ soc: 0 });
    logsService.lastSync.mockResolvedValueOnce({});
    expect((await get().expect(200)).body.data).toEqual({ soc: null });
  });
  it('exposes Premium telemetry without GPS by default', async () => {
    const expiry = new Date(Date.now() + 3600000);
    premiumService.getExpiryDate.mockResolvedValue(expiry);
    expect((await get().expect(200)).body).toEqual({
      premium: true,
      premiumUntil: expiry.toISOString(),
      data: {
        soc: 0,
        socDisplay: 0,
        socBMS: 42,
        charging: false,
        dcBatteryPower: -7,
        timestamp: sample.timestamp,
        updatedAt: sample.updatedAt.toISOString(),
      },
    });
    const { data } = (await get('?includeLocation=true').expect(200)).body;
    expect(data).toMatchObject({
      latitude: 51,
      longitude: 7,
      altitude: 100,
      accuracy: 10,
    });
    expect(data).not.toHaveProperty('token');
    expect(data).not.toHaveProperty('unknownFutureField');
  });
  it('reevaluates entitlement on upgrade, expiry, and renewal', async () => {
    for (const active of [false, true, false, true]) {
      premiumService.getExpiryDate.mockResolvedValue(
        active ? new Date(Date.now() + 3600000) : new Date(0),
      );
      const { body } = await get('?includeLocation=true').expect(200);
      expect(body.premium).toBe(active);
      expect('charging' in body.data).toBe(active);
      expect('latitude' in body.data).toBe(active);
    }
  });
  it('rejects missing credentials, bad tokens and mismatched AKeys', async () => {
    await request(app.getHttpServer())
      .get('/integrations/homeassistant/123456')
      .expect(401);
    await request(app.getHttpServer())
      .get('/integrations/homeassistant/123456')
      .set('Authorization', `123456 ${'b'.repeat(20)}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/integrations/homeassistant/654321')
      .set('Authorization', `123456 ${token}`)
      .expect(403);
  });
  it('treats a non-true GPS query value as false with production validation', async () => {
    premiumService.getExpiryDate.mockResolvedValue(
      new Date(Date.now() + 3600000),
    );
    const { body } = await get('?includeLocation=yes').expect(200);
    expect(body.premium).toBe(true);
    expect(body.data).toMatchObject({ soc: 0, socBMS: 42, charging: false });
    for (const field of ['latitude', 'longitude', 'altitude', 'accuracy']) {
      expect(body.data).not.toHaveProperty(field);
    }
  });
  it('does not grant access when entitlement lookup fails', async () => {
    premiumService.getExpiryDate.mockRejectedValue(
      new Error('Subscription service unavailable'),
    );
    const { body } = await get().expect(500);
    expect(body).not.toHaveProperty('data');
  });
});
