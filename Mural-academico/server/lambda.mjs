import serverless from 'serverless-http';
import { handleApiRequest } from './api.mjs';

// Envolve a sua API nativa do Node.js num formato que a AWS Lambda compreende
export const handler = serverless(async (req, res) => {
  const handled = await handleApiRequest(req, res);
  
  // Se a rota não for capturada pela sua API, devolve erro 404
  if (!handled) {
    res.statusCode = 404;
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ error: 'Rota não encontrada na Lambda.' }));
  }
});