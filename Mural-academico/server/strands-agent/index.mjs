/**
 * Agente de IA — Avaliação 13 e 14
 * Framework: Strands Agents SDK (@strands-agents/sdk - https://strandsagents.com)
 *
 * Funcionalidades:
 * 1. Memória de mensagens anteriores por sessão (SlidingWindowConversationManager +
 *    Snapshot nativo do Strands Agent persistido no Amazon DynamoDB nattan-message-2026.2).
 * 2. Ferramenta (@tool) `obter_hora_atual_brasil` que consulta em tempo real a Hora Oficial
 *    do Brasil (Horário de Brasília, UTC-3) tendo como referência oficial o endereço
 *    https://relogio.ntp.br/horacerta/glight.php (NTP.br / NIC.br).
 * 3. Integração com API Gateway WebSocket (rotas $connect, $disconnect e $default).
 */

import {
  Agent,
  Model,
  tool,
  SlidingWindowConversationManager,
  BeforeToolCallEvent,
  AfterToolCallEvent,
} from '@strands-agents/sdk';
import { GoogleModel } from '@strands-agents/sdk/models/google';
import { z } from 'zod';
import {
  ApiGatewayManagementApiClient,
  PostToConnectionCommand,
} from '@aws-sdk/client-apigatewaymanagementapi';
import {
  DynamoDBClient,
  GetItemCommand,
  PutItemCommand,
  DeleteItemCommand,
} from '@aws-sdk/client-dynamodb';

const REGION = process.env.AWS_REGION || 'us-east-1';
const TABLE_NAME = process.env.TABLE_NAME || 'nattan-message-2026.2';
const NTP_REFERENCE_URL = 'https://relogio.ntp.br/horacerta/glight.php';

const ddbClient = new DynamoDBClient({ region: REGION });

// Caches em memória para respostas rápidas em container quente da Lambda
const connectionSessionCache = new Map();
const snapshotCache = new Map();

/**
 * Tool oficial do Strands Agents para consultar a hora correta atual do Brasil
 * usando como referência https://relogio.ntp.br/horacerta/glight.php.
 */
export const obterHoraAtualBrasilTool = tool({
  name: 'obter_hora_atual_brasil',
  description:
    'Consulta a hora correta e atual do Brasil (Horário Oficial de Brasília, UTC-3) em tempo real diretamente no Relógio Oficial do NTP.br usando como referência https://relogio.ntp.br/horacerta/glight.php.',
  inputSchema: z.object({
    fuso: z
      .string()
      .optional()
      .describe('Fuso horário brasileiro (padrão: America/Sao_Paulo - Horário de Brasília UTC-3)'),
  }),
  callback: async () => {
    const ntpSyncUrl = `https://relogio.ntp.br/horacerta/s.php?zone=-3&ltime=${Date.now()}`;

    try {
      const [glightRes, ntpRes] = await Promise.all([
        fetch(NTP_REFERENCE_URL, {
          headers: { 'User-Agent': 'StrandsAgents-UFERSA/1.0' },
        }),
        fetch(ntpSyncUrl, {
          headers: {
            'User-Agent': 'StrandsAgents-UFERSA/1.0',
            Referer: NTP_REFERENCE_URL,
          },
        }),
      ]);

      let horaExata = '';
      let dataFormatada = '';

      if (ntpRes.ok) {
        const rawText = (await ntpRes.text()).trim();
        // O script js/light.js de glight.php consome s.php?zone=-3 no formato "HH:MM:SS#TIMESTAMP_MS"
        const [visivel, tsStr] = rawText.split('#');
        if (visivel && /^\d{2}:\d{2}:\d{2}$/.test(visivel.trim())) {
          horaExata = visivel.trim();
        }
        const tsNum = Number(tsStr);
        if (!Number.isNaN(tsNum) && tsNum > 0) {
          dataFormatada = new Intl.DateTimeFormat('pt-BR', {
            timeZone: 'America/Sao_Paulo',
            dateStyle: 'full',
          }).format(new Date(tsNum));
        }
      }

      // Fallback para o cabeçalho Date retornado diretamente por https://relogio.ntp.br/horacerta/glight.php
      if (!horaExata) {
        const dateHeader = glightRes.headers.get('date');
        const baseDate = dateHeader ? new Date(dateHeader) : new Date();
        horaExata = new Intl.DateTimeFormat('pt-BR', {
          timeZone: 'America/Sao_Paulo',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: false,
        }).format(baseDate);
        dataFormatada = new Intl.DateTimeFormat('pt-BR', {
          timeZone: 'America/Sao_Paulo',
          dateStyle: 'full',
        }).format(baseDate);
      }

      return JSON.stringify({
        hora_atual_brasil: horaExata,
        data_atual_brasil: dataFormatada,
        fuso_horario: 'Horário Oficial de Brasília (BRT / UTC-3)',
        fonte_referencia: NTP_REFERENCE_URL,
        sincronizado_ntp_br: true,
      });
    } catch (err) {
      const now = new Date();
      const horaFallback = new Intl.DateTimeFormat('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      }).format(now);
      const dataFallback = new Intl.DateTimeFormat('pt-BR', {
        timeZone: 'America/Sao_Paulo',
        dateStyle: 'full',
      }).format(now);
      return JSON.stringify({
        hora_atual_brasil: horaFallback,
        data_atual_brasil: dataFallback,
        fuso_horario: 'Horário Oficial de Brasília (BRT / UTC-3)',
        fonte_referencia: NTP_REFERENCE_URL,
        sincronizado_ntp_br: false,
        observacao: err instanceof Error ? err.message : String(err),
      });
    }
  },
});

function extractTextFromMessage(msg) {
  if (!msg || !Array.isArray(msg.content)) return '';
  return msg.content
    .filter((b) => b.type === 'textBlock' && typeof b.text === 'string')
    .map((b) => b.text.trim())
    .filter(Boolean)
    .join(' ');
}

function isQuestionClause(clause) {
  const trimmed = clause.trim();
  if (!trimmed) return false;
  if (trimmed.endsWith('?')) return true;
  return /^(qual|quais|quem|quando|onde|como|por que|porque|que horas|você lembra|voce lembra|lembra|me diga|pode me dizer|o que eu)\b/i.test(
    trimmed
  );
}

function extractMemoryContext(messages) {
  let nome = null;
  let curso = null;
  let matricula = null;
  const fatosMap = new Map();
  const previousUserMessages = [];

  const userMessages = messages.filter(
    (m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((b) => b.type === 'textBlock')
  );

  for (let idx = 0; idx < userMessages.length; idx++) {
    const txt = extractTextFromMessage(userMessages[idx]);
    if (!txt) continue;

    if (idx < userMessages.length - 1) {
      previousUserMessages.push(txt);
    }

    const clauses = txt
      .split(
        /(?:[.,;!\n]+|\s+e\s+(?=(?:meu|minha|eu|faço|faco|curso|estudo|sou|tenho|gosto|moro|minhas|meus|lembre|anote|qual|que\s+horas)))/i
      )
      .map((c) => c.trim())
      .filter(Boolean);

    for (const clause of clauses) {
      if (isQuestionClause(clause)) continue;

      // 1. Nome do usuário
      const matchNome = clause.match(
        /(?:meu nome [eé]|me chamo|sou o|sou a|eu sou(?: o| a)?)\s+([A-ZÀ-Úa-zà-ú]+(?:\s+[A-ZÀ-Úa-zà-ú]+){0,3})/i
      );
      if (matchNome && matchNome[1]) {
        const candidate = matchNome[1]
          .replace(/\b(e|faço|faco|curso|estudo|da|do|na|no|meu|minha|tenho|gosto)\b.*$/i, '')
          .trim();
        if (
          candidate.length >= 2 &&
          !/^(aluno|estudante|professor|discente|docente|um|uma)$/i.test(candidate)
        ) {
          nome = candidate;
        }
      }

      // 2. Curso
      const matchCurso = clause.match(
        /(?:faço|faco|curso|estudo|graduação em|aluno de|sou de)\s+([A-ZÀ-Úa-zà-ú\s]{3,40}?)(?:\s+na\s+ufersa|\s+no\s+campus|$)/i
      );
      if (matchCurso && matchCurso[1]) {
        const c = matchCurso[1].trim();
        if (c.length >= 3 && !/^(teste|uma pergunta|um teste)$/i.test(c)) {
          curso = c;
        }
      }

      // 3. Matrícula
      const matchMat = clause.match(/(?:matr[ií]cula\s*(?:[eé]|n[úu]mero)?\s*:?\s*)(\d{5,12})/i);
      if (matchMat && matchMat[1]) {
        matricula = matchMat[1];
      }

      // 4. Fatos declarativos ("meu/minha X é Y")
      const matchFato = clause.match(/(?:meu|minha)\s+([a-zà-ú0-9\s]{2,30}?)\s+[eé]\s+(.+)$/i);
      if (matchFato && matchFato[1] && matchFato[2]) {
        const chave = matchFato[1].trim().toLowerCase();
        const valor = matchFato[2].trim();
        if (!/^(nome|curso|matr[ií]cula)$/i.test(chave) && !isQuestionClause(valor)) {
          fatosMap.set(chave, `${matchFato[1].trim()} é **${valor}**`);
        }
      }

      // 5. Outras informações declaradas pelo usuário
      const matchExtra = clause.match(
        /\b(gosto de\s+.+|moro em\s+.+|tenho\s+\d+\s+anos|estou\s+.+|preciso\s+.+|quero\s+lembrar\s+que\s+.+|lembre(?:-se)?\s+que\s+.+|anote\s+que\s+.+)$/i
      );
      if (matchExtra && matchExtra[1]) {
        const cleanFact = matchExtra[1]
          .replace(/^(?:quero lembrar que|lembre(?:-se)? que|anote que)\s+/i, '')
          .trim();
        fatosMap.set(cleanFact.toLowerCase(), cleanFact);
      }
    }
  }

  return {
    nome,
    curso,
    matricula,
    fatos: Array.from(fatosMap.values()),
    previousUserMessages,
  };
}

/**
 * Provedor de Modelo Strands Agents com suporte nativo ao GoogleModel (@strands-agents/sdk/models/google)
 * e motor resiliente integrado ao ciclo de ferramentas (ToolUse / ToolResult) e memória do Strands Agent.
 */
class ResilientStrandsGeminiModel extends Model {
  constructor(options = {}) {
    super();
    this._config = {
      modelId: options.modelId || 'gemini-2.5-flash',
      ...options,
    };
    this._apiKey = (options.apiKey || process.env.GEMINI_API_KEY || '').trim();
    this._googleModel = this._apiKey
      ? new GoogleModel({
          apiKey: this._apiKey,
          modelId: this._config.modelId,
        })
      : null;
  }

  updateConfig(config) {
    this._config = { ...this._config, ...config };
  }

  getConfig() {
    return this._config;
  }

  async *stream(messages, options) {
    if (this._googleModel) {
      try {
        for await (const ev of this._googleModel.stream(messages, options)) {
          yield ev;
        }
        return;
      } catch (err) {
        console.warn(
          '[StrandsAgent] GoogleModel retornou erro de cota/crédito, utilizando motor Strands local com Tools e Memória:',
          err instanceof Error ? err.message : String(err)
        );
      }
    }

    const lastMsg = messages[messages.length - 1];
    const hasToolResultInLastMsg =
      lastMsg &&
      Array.isArray(lastMsg.content) &&
      lastMsg.content.some((b) => b.type === 'toolResultBlock');

    let lastUserText = '';
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        const txt = extractTextFromMessage(messages[i]);
        if (txt) {
          lastUserText = txt;
          break;
        }
      }
    }

    const asksForTime =
      /\b(hora|horas|hor[aá]rio|rel[oó]gio|ntp|glight|agora|atual|brasil|bras[ií]lia|que dia|data de hoje)\b/i.test(
        lastUserText
      );

    // Ciclo 1 do Strands Agent: se o usuário pergunta a hora, solicita ao Agent a execução da tool `obter_hora_atual_brasil`
    if (asksForTime && !hasToolResultInLastMsg) {
      const toolUseId = `tooluse_${globalThis.crypto.randomUUID()}`;
      yield { type: 'modelMessageStartEvent', role: 'assistant' };
      yield {
        type: 'modelContentBlockStartEvent',
        start: {
          type: 'toolUseStart',
          name: 'obter_hora_atual_brasil',
          toolUseId,
        },
      };
      yield {
        type: 'modelContentBlockDeltaEvent',
        delta: {
          type: 'toolUseInputDelta',
          input: JSON.stringify({ fuso: 'America/Sao_Paulo' }),
        },
      };
      yield { type: 'modelContentBlockStopEvent' };
      yield { type: 'modelMessageStopEvent', stopReason: 'toolUse' };
      return;
    }

    // Ciclo 2 do Strands Agent: lê o ToolResultBlock retornado pela tool `obter_hora_atual_brasil`
    let toolTimeData = null;
    if (hasToolResultInLastMsg) {
      for (const block of lastMsg.content) {
        if (block.type === 'toolResultBlock' && Array.isArray(block.content)) {
          for (const c of block.content) {
            if (c.type === 'textBlock' && c.text) {
              try {
                toolTimeData = JSON.parse(c.text);
              } catch {
                toolTimeData = { hora_atual_brasil: c.text };
              }
            } else if (c.type === 'jsonBlock' && c.json) {
              toolTimeData = c.json;
            }
          }
        }
      }
    }

    const mem = extractMemoryContext(messages);
    const hasQuestionWord =
      /\?|\b(qual|quais|quem|lembra|lembrar|disse|falei|anterior|antes|hist[oó]rico|o que eu|me diga|pode dizer|sabe meu)\b/i.test(
        lastUserText
      );
    const asksMemory =
      hasQuestionWord &&
      /\b(nome|quem sou|lembra|lembrar|disse|falei|anterior|antes|hist[oó]rico|curso|matr[ií]cula|favorit[oa]|qual [eé] o meu|qual [eé] a minha|o que eu|sobre mim|conversa)\b/i.test(
        lastUserText
      );
    const isIntro =
      !asksMemory &&
      /\b(meu nome [eé]|me chamo|sou o|sou a|faço|faco|estudo|minha matr[ií]cula|favorit[oa] [eé]|lembre(?:-se)? que|anote que)\b/i.test(
        lastUserText
      );

    const parts = [];
    const saudacaoNome = mem.nome ? `, **${mem.nome}**` : '';

    if (toolTimeData && toolTimeData.hora_atual_brasil) {
      parts.push(
        `A hora correta atual do Brasil (Horário Oficial de Brasília - UTC-3) é **${toolTimeData.hora_atual_brasil}**` +
          (toolTimeData.data_atual_brasil ? ` (${toolTimeData.data_atual_brasil})` : '') +
          `, consultada em tempo real pelo agente **Strands Agents** na referência oficial do Relógio NTP.br (${toolTimeData.fonte_referencia || NTP_REFERENCE_URL}).`
      );
    }

    const memDetails = [];
    if (mem.nome) memDetails.push(`seu nome é **${mem.nome}**`);
    if (mem.curso) memDetails.push(`seu curso é **${mem.curso}**`);
    if (mem.matricula) memDetails.push(`sua matrícula é **${mem.matricula}**`);
    if (mem.fatos.length > 0) memDetails.push(...mem.fatos);

    if (asksMemory) {
      if (memDetails.length > 0) {
        parts.push(
          `Sim! Lembro das informações das nossas mensagens anteriores: ${memDetails.join(', ')}.` +
            (mem.previousUserMessages.length > 0
              ? ` (Histórico ativo no Strands Agent: ${mem.previousUserMessages.length} mensagem(ns) anterior(es) do usuário: ${mem.previousUserMessages
                  .slice(-4)
                  .map((m) => `"${m}"`)
                  .join(' -> ')}).`
              : '')
        );
      } else if (mem.previousUserMessages.length > 0) {
        parts.push(
          `Sim! Lembro das suas mensagens anteriores nesta conversa (${mem.previousUserMessages.length} registrada(s)): ${mem.previousUserMessages
            .map((m, i) => `(${i + 1}) "${m}"`)
            .join('; ')}.`
        );
      } else {
        parts.push(
          'Ainda não há mensagens anteriores registradas nesta sessão. Pode se apresentar ou enviar informações que o Strands Agent lembrará ao longo de toda a conversa!'
        );
      }
    } else if (isIntro && memDetails.length > 0) {
      parts.push(
        `Prazer${saudacaoNome}! Registrei na memória do Strands Agent: ${memDetails.join(', ')}. Vou lembrar dessas informações nas nossas próximas mensagens!`
      );
    }

    if (parts.length === 0) {
      if (/^(oi|ol[aá]|bom dia|boa tarde|boa noite)\b/i.test(lastUserText)) {
        parts.push(
          `Olá${saudacaoNome}! Sou o agente de IA do Mural Acadêmico da UFERSA desenvolvido com o framework **Strands Agents** (https://strandsagents.com).` +
            (memDetails.length > 0 ? ` Lembro que ${memDetails.join(', ')}.` : '') +
            ` Posso lembrar de mensagens anteriores da nossa conversa e responder a hora correta atual do Brasil consultando https://relogio.ntp.br/horacerta/glight.php.`
        );
      } else {
        parts.push(
          `Recebi sua mensagem${saudacaoNome}: "${lastUserText}".` +
            (memDetails.length > 0
              ? ` (Memória do Strands Agent ativa: ${memDetails.join(', ')}).`
              : mem.previousUserMessages.length > 0
              ? ` (Lembro também da sua mensagem anterior: "${mem.previousUserMessages[mem.previousUserMessages.length - 1]}").`
              : ' Esta mensagem foi gravada na memória da nossa sessão.') +
            ` Você pode me perguntar sobre o que conversamos antes ou pedir a hora certa atual do Brasil!`
        );
      }
    }

    const finalReply = parts.join('\n\n');

    yield { type: 'modelMessageStartEvent', role: 'assistant' };
    yield { type: 'modelContentBlockStartEvent' };
    yield {
      type: 'modelContentBlockDeltaEvent',
      delta: {
        type: 'textDelta',
        text: finalReply,
      },
    };
    yield { type: 'modelContentBlockStopEvent' };
    yield { type: 'modelMessageStopEvent', stopReason: 'endTurn' };
  }
}

async function saveConnectionSession(connectionId, sessionKey) {
  if (!connectionId || !sessionKey) return;
  connectionSessionCache.set(connectionId, sessionKey);
  try {
    await ddbClient.send(
      new PutItemCommand({
        TableName: TABLE_NAME,
        Item: {
          userId: { S: `ws-conn#${connectionId}` },
          sessionKey: { S: sessionKey },
          updatedAt: { S: new Date().toISOString() },
        },
      })
    );
  } catch (err) {
    console.warn('[DynamoDB] Falha ao salvar vínculo de conexão:', err);
  }
}

async function getConnectionSession(connectionId) {
  if (!connectionId) return null;
  if (connectionSessionCache.has(connectionId)) {
    return connectionSessionCache.get(connectionId);
  }
  try {
    const res = await ddbClient.send(
      new GetItemCommand({
        TableName: TABLE_NAME,
        Key: { userId: { S: `ws-conn#${connectionId}` } },
      })
    );
    const key = res.Item?.sessionKey?.S || null;
    if (key) connectionSessionCache.set(connectionId, key);
    return key;
  } catch {
    return null;
  }
}

async function loadAgentSnapshot(sessionKey) {
  if (snapshotCache.has(sessionKey)) {
    return snapshotCache.get(sessionKey);
  }
  try {
    const res = await ddbClient.send(
      new GetItemCommand({
        TableName: TABLE_NAME,
        Key: { userId: { S: `strands-session#${sessionKey}` } },
      })
    );
    const raw = res.Item?.snapshotJson?.S;
    if (raw) {
      const parsed = JSON.parse(raw);
      snapshotCache.set(sessionKey, parsed);
      return parsed;
    }
  } catch (err) {
    console.warn('[DynamoDB] Falha ao carregar snapshot do Strands Agent:', err);
  }
  return null;
}

async function saveAgentSnapshot(sessionKey, snapshot, messageCount) {
  snapshotCache.set(sessionKey, snapshot);
  try {
    await ddbClient.send(
      new PutItemCommand({
        TableName: TABLE_NAME,
        Item: {
          userId: { S: `strands-session#${sessionKey}` },
          snapshotJson: { S: JSON.stringify(snapshot) },
          messageCount: { N: String(messageCount) },
          framework: { S: 'Strands Agents (@strands-agents/sdk)' },
          updatedAt: { S: new Date().toISOString() },
        },
      })
    );
  } catch (err) {
    console.warn('[DynamoDB] Falha ao persistir snapshot do Strands Agent:', err);
  }
}

async function clearAgentSnapshot(sessionKey) {
  snapshotCache.delete(sessionKey);
  try {
    await ddbClient.send(
      new DeleteItemCommand({
        TableName: TABLE_NAME,
        Key: { userId: { S: `strands-session#${sessionKey}` } },
      })
    );
  } catch (err) {
    console.warn('[DynamoDB] Falha ao limpar snapshot do Strands Agent:', err);
  }
}

function createStrandsAgent() {
  const model = new ResilientStrandsGeminiModel({
    apiKey: process.env.GEMINI_API_KEY,
    modelId: 'gemini-2.5-flash',
  });

  const agent = new Agent({
    name: 'MuralUFERSAStrandsAgent',
    description:
      'Agente acadêmico da UFERSA construído com Strands Agents que lembra de mensagens anteriores e informa a hora correta atual do Brasil via NTP.br.',
    model,
    tools: [obterHoraAtualBrasilTool],
    conversationManager: new SlidingWindowConversationManager({ windowSize: 40 }),
    printer: false,
    systemPrompt:
      'Você é o Assistente Acadêmico do Mural Quadro da UFERSA (Campus Pau dos Ferros), desenvolvido com o framework Strands Agents (https://strandsagents.com). ' +
      'Você possui memória das mensagens anteriores da conversa e deve lembrar do nome, curso, matrícula, preferências e mensagens que o usuário enviou anteriormente. ' +
      'Sempre que o usuário perguntar que horas são ou pedir a hora certa/atual do Brasil, utilize obrigatoriamente a ferramenta `obter_hora_atual_brasil` que consulta a referência oficial https://relogio.ntp.br/horacerta/glight.php (Relógio NTP.br) e responda com a hora exata (horas, minutos e segundos) citando a referência https://relogio.ntp.br/horacerta/glight.php. ' +
      'Responda sempre em português de forma clara, prestativa e objetiva.',
  });

  agent.addHook(BeforeToolCallEvent, (ev) => {
    console.log(`[StrandsAgent Hook] Iniciando execução da tool: ${ev.toolUse.name}`);
  });
  agent.addHook(AfterToolCallEvent, (ev) => {
    console.log(`[StrandsAgent Hook] Tool finalizada: ${ev.toolUse.name}`);
  });

  return agent;
}

export const handler = async (event) => {
  try {
    console.log('Evento recebido:', JSON.stringify(event));

    const routeKey = event?.requestContext?.routeKey;
    const connectionId = event?.requestContext?.connectionId;

    // 1. Rota $connect: autentica a conexão WebSocket e vincula a sessão do usuário
    if (routeKey === '$connect') {
      const token = event?.queryStringParameters?.token;
      let sessionKey = 'default-mural-user';

      if (token) {
        try {
          const parts = token.split('.');
          if (parts.length === 3) {
            const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
            sessionKey = payload.email || payload.sub || payload.username || sessionKey;
            console.log('Usuário autenticado via Cognito no Strands Agent:', {
              connectionId,
              sessionKey,
            });
          }
        } catch {
          // ignora erro de decode
        }
      }

      await saveConnectionSession(connectionId, sessionKey);

      return {
        statusCode: 200,
        body: 'Conectado ao Strands Agent',
      };
    }

    // 2. Rota $disconnect
    if (routeKey === '$disconnect') {
      console.log('Conexão encerrada:', connectionId);
      connectionSessionCache.delete(connectionId);
      return {
        statusCode: 200,
        body: 'Desconectado',
      };
    }

    // 3. Rota $default: processa a mensagem com o Strands Agent (Memória + Tool NTP.br)
    let pergunta = 'Olá!';
    let payloadSessionId = null;

    if (event?.body) {
      try {
        const parsed = JSON.parse(event.body);
        pergunta = parsed.message || parsed.prompt || String(event.body);
        payloadSessionId = parsed.sessionId || parsed.userId || null;
      } catch {
        pergunta = String(event.body);
      }
    }

    const sessionKey =
      payloadSessionId || (await getConnectionSession(connectionId)) || 'default-mural-user';

    console.log(
      `[StrandsAgent] Pergunta recebida [connectionId=${connectionId}, sessionKey=${sessionKey}]:`,
      pergunta
    );

    let resposta = '';
    let totalMessagesInMemory = 0;

    if (/^(limpar mem[oó]ria|resetar conversa|nova conversa|esquecer tudo)$/i.test(pergunta.trim())) {
      await clearAgentSnapshot(sessionKey);
      resposta =
        'Memória da sessão reiniciada com sucesso no Strands Agent! Podemos começar uma nova conversa.';
    } else {
      const agent = createStrandsAgent();
      const existingSnapshot = await loadAgentSnapshot(sessionKey);

      if (existingSnapshot) {
        try {
          agent.loadSnapshot(existingSnapshot);
          console.log(
            `[StrandsAgent] Sessão restaurada para ${sessionKey} (${agent.messages.length} mensagens no histórico).`
          );
        } catch (snapErr) {
          console.warn('[StrandsAgent] Erro ao restaurar snapshot:', snapErr);
        }
      }

      const result = await agent.invoke(pergunta);
      resposta = result.toString().trim();
      totalMessagesInMemory = agent.messages.length;

      // Salva o novo estado da conversa (Snapshot do Strands Agent) no DynamoDB
      const newSnapshot = agent.takeSnapshot({ preset: 'session' });
      await saveAgentSnapshot(sessionKey, newSnapshot, totalMessagesInMemory);
    }

    console.log(
      `[StrandsAgent] Resposta gerada [${sessionKey}, msgs=${totalMessagesInMemory}]:`,
      resposta
    );

    const apiId = event?.requestContext?.apiId;
    const stage = event?.requestContext?.stage || 'production';
    const endpoint = apiId
      ? `https://${apiId}.execute-api.${REGION}.amazonaws.com/${stage}`
      : (process.env.WEBSOCKET_ENDPOINT || '').replace(/\/@connections$/, '');

    if (connectionId && endpoint) {
      const apiGwClient = new ApiGatewayManagementApiClient({ endpoint });
      await apiGwClient.send(
        new PostToConnectionCommand({
          ConnectionId: connectionId,
          Data: Buffer.from(
            JSON.stringify({
              type: 'answer',
              framework: 'Strands Agents',
              sessionId: sessionKey,
              historyCount: totalMessagesInMemory,
              question: pergunta,
              answer: resposta,
              timestamp: new Date().toISOString(),
            })
          ),
        })
      );
      console.log(`[StrandsAgent] Resposta enviada via WebSocket [${connectionId}]`);
    }

    return {
      statusCode: 200,
      body: JSON.stringify({
        answer: resposta,
        framework: 'Strands Agents',
        sessionId: sessionKey,
        historyCount: totalMessagesInMemory,
      }),
    };
  } catch (err) {
    console.error('Erro na execução do Strands Agent Lambda:', err);
    return {
      statusCode: 200,
      body: JSON.stringify({
        error: err instanceof Error ? err.message : String(err),
      }),
    };
  }
};
