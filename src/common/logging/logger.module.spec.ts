import { Test } from '@nestjs/testing';
import { INestApplication, Controller, Get } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PinoLogger } from 'nestjs-pino';
import * as request from 'supertest';
import { LoggerModule } from './logger.module';

@Controller('test-logging')
class TestLoggingController {
  @Get()
  ping() {
    return { ok: true };
  }
}

describe('LoggerModule', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true, ignoreEnvFile: true }), LoggerModule],
      controllers: [TestLoggingController],
    }).compile();

    app = moduleRef.createNestApplication();
    await app.init();
  });

  afterAll(async () => {
    await app.close();
  });

  it('sets x-correlation-id header on responses', async () => {
    const res = await request(app.getHttpServer()).get('/test-logging').expect(200);
    expect(res.headers['x-correlation-id']).toBeDefined();
  });

  it('preserves incoming x-correlation-id header on responses', async () => {
    const res = await request(app.getHttpServer())
      .get('/test-logging')
      .set('x-correlation-id', 'corr-12345')
      .expect(200);
    expect(res.headers['x-correlation-id']).toBe('corr-12345');
  });

  it('redacts phone and email fields from emitted logs', async () => {
    const output: string[] = [];
    const originalWrite = process.stdout.write.bind(process.stdout);
    const writeSpy = jest
      .spyOn(process.stdout, 'write')
      .mockImplementation((chunk: any, ...args: any[]) => {
        const line = chunk.toString();
        if (line.includes('pii-redaction-test')) {
          output.push(line);
          return true;
        }
        return originalWrite(chunk, ...args);
      });

    try {
      const logger = await app.resolve(PinoLogger);
      logger.info(
        {
          phoneNumber: '+2348012345678',
          user: { email: 'person@example.com', phone: '+2348098765432' },
        },
        'pii-redaction-test',
      );
    } finally {
      writeSpy.mockRestore();
    }

    expect(output).toHaveLength(1);
    expect(output[0]).toContain('[REDACTED]');
    expect(output[0]).not.toContain('+2348012345678');
    expect(output[0]).not.toContain('person@example.com');
    expect(output[0]).not.toContain('+2348098765432');
  });
});
