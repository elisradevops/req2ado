import express from 'express';
import request from 'supertest';

// main.ts trusts one proxy hop: req.ip is the address nginx appended, not one a client wrote into X-Forwarded-For itself.
describe('trust proxy = 1 (main.ts)', () => {
  const app = express();
  app.set('trust proxy', 1);
  app.get('/ip', (req, res) => res.json({ ip: req.ip }));

  it('takes the address the proxy appended', async () => {
    const res = await request(app).get('/ip').set('X-Forwarded-For', '10.9.8.7');
    expect(res.body.ip).toBe('10.9.8.7');
  });

  it('ignores an address the client put before it', async () => {
    const res = await request(app).get('/ip').set('X-Forwarded-For', '1.2.3.4, 10.9.8.7');
    expect(res.body.ip).toBe('10.9.8.7');
  });
});
