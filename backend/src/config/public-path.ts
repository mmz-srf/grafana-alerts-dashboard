import { join } from 'path';

/** Directory with the built frontend (copied next to dist/ in the Docker image). */
export const PUBLIC_PATH = join(__dirname, '..', '..', 'public');
