// The upload library reads a file name as Latin-1, so a Hebrew name arrives as unreadable characters.

/** The name as the browser sent it (UTF-8). A name that is not UTF-8 read as Latin-1 is returned unchanged. */
export function utf8FileName(name: string): string {
  if ([...name].some((c) => c.charCodeAt(0) > 0xff)) return name;
  const decoded = Buffer.from(name, 'latin1').toString('utf8');
  return decoded.includes('\uFFFD') ? name : decoded;
}

/** Multer `fileFilter` for every upload route: fixes the name before the route reads it, and accepts every file. */
export function readUploadNameAsUtf8(_req: unknown, file: { originalname: string }, done: (error: null, accept: boolean) => void): void {
  file.originalname = utf8FileName(file.originalname);
  done(null, true);
}
