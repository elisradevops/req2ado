import express from 'express';
import multer from 'multer';
import request from 'supertest';
import { readUploadNameAsUtf8, utf8FileName } from './upload-name';

describe('utf8FileName', () => {
  it.each(['דרישות מערכת.xlsx', 'café – v2.docx', 'plain name.pdf'])('restores %s after a Latin-1 read', (name) => {
    expect(utf8FileName(Buffer.from(name, 'utf8').toString('latin1'))).toBe(name);
  });

  it('keeps a name that already holds characters outside Latin-1', () => {
    expect(utf8FileName('דרישות.xlsx')).toBe('דרישות.xlsx');
  });

  it('keeps a Latin-1 name whose bytes are not UTF-8', () => {
    expect(utf8FileName('caf\u00e9.docx')).toBe('caf\u00e9.docx');
  });

  it('gives a route the Hebrew name of an uploaded file', async () => {
    const app = express();
    app.post('/', multer({ fileFilter: readUploadNameAsUtf8 }).single('file'), (req, res) => {
      res.json({ name: req.file?.originalname });
    });

    const response = await request(app).post('/').attach('file', Buffer.from('x'), 'דרישות מערכת.xlsx');

    expect(response.body.name).toBe('דרישות מערכת.xlsx');
  });
});
