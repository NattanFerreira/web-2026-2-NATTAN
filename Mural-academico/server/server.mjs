import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hashPassword } from './auth.mjs';

// --- CONFIGURAÇÃO DYNAMODB ---
import { DynamoDBClient } from '@aws-sdk/client-dynamodb';
import { 
  DynamoDBDocumentClient, 
  PutCommand, 
  GetCommand, 
  ScanCommand, 
  UpdateCommand, 
  DeleteCommand 
} from '@aws-sdk/lib-dynamodb';

const client = new DynamoDBClient({ region: process.env.AWS_REGION || 'us-east-1' });
const docClient = DynamoDBDocumentClient.from(client);
const OCORRENCIAS_TABLE = process.env.DYNAMODB_TABLE_OCORRENCIAS || 'MuralOcorrencias';
// -----------------------------

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const DATA_DIR = path.join(__dirname, 'data');
if (!fs.existsSync(DATA_DIR)) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
}

const DB_PATH = path.join(DATA_DIR, 'quadro.db');
const db = new DatabaseSync(DB_PATH);

// Criação das tabelas relacionais do sistema (APENAS USUÁRIOS E AVISOS AGORA)
db.exec(`
  CREATE TABLE IF NOT EXISTS usuarios (
    id_usuario TEXT PRIMARY KEY,
    nome TEXT NOT NULL,
    email_institucional TEXT UNIQUE NOT NULL,
    perfil TEXT NOT NULL CHECK(perfil IN ('ADMINISTRADOR', 'LEITOR')),
    cargo TEXT NOT NULL,
    avatar TEXT NOT NULL,
    senha_hash TEXT NOT NULL,
    salt TEXT NOT NULL,
    created_at TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS avisos (
    id_aviso TEXT PRIMARY KEY,
    titulo TEXT NOT NULL,
    conteudo TEXT NOT NULL,
    categoria TEXT NOT NULL,
    local_bloco TEXT NOT NULL,
    id_autor TEXT NOT NULL,
    nome_autor TEXT NOT NULL,
    nome_anexo TEXT,
    url_anexo TEXT,
    tamanho_anexo TEXT,
    data_publicacao TEXT NOT NULL,
    FOREIGN KEY(id_autor) REFERENCES usuarios(id_usuario)
  );
`);

// Função para semear dados iniciais no primeiro boot (SQLite)
function seedDatabase() {
  const countUsers = db.prepare('SELECT COUNT(*) as count FROM usuarios').get();
  if (countUsers.count === 0) {
    console.log('[DB] Inicializando banco de dados com dados sementes institucionais...');

    const adminAuth = hashPassword('admin123');
    const stmtUser = db.prepare(`
      INSERT INTO usuarios (id_usuario, nome, email_institucional, perfil, cargo, avatar, senha_hash, salt, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmtUser.run(
      'user-renato',
      'Prof. Renato',
      'renato.docente@ufersa.edu.br',
      'ADMINISTRADOR',
      'Docente · Coordenação de Curso',
      'PR',
      adminAuth.hash,
      adminAuth.salt,
      new Date().toISOString()
    );

    const adminInstAuth = hashPassword('admin123');
    stmtUser.run(
      'user-admin-institucional',
      'Administrador Geral',
      'admin@ufersa.edu.br',
      'ADMINISTRADOR',
      'Suporte & Gestão Acadêmica',
      'AG',
      adminInstAuth.hash,
      adminInstAuth.salt,
      new Date().toISOString()
    );

    const studentAuth = hashPassword('aluno123');
    stmtUser.run(
      'user-luiza',
      'Luiza Martins',
      'luiza.martins@ufersa.edu.br',
      'LEITOR',
      'Discente · Ciência da Computação',
      'LM',
      studentAuth.hash,
      studentAuth.salt,
      new Date().toISOString()
    );
  }

  const countAvisos = db.prepare('SELECT COUNT(*) as count FROM avisos').get();
  if (countAvisos.count === 0) {
    const stmtAviso = db.prepare(`
      INSERT INTO avisos (id_aviso, titulo, conteudo, categoria, local_bloco, id_autor, nome_autor, nome_anexo, url_anexo, tamanho_anexo, data_publicacao)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    stmtAviso.run(
      'aviso-1',
      'Edital de monitoria 2026.2 publicado',
      'Estão abertas as inscrições para o processo seletivo de monitoria do semestre 2026.2...',
      'Editais',
      'Coordenação — Bloco C',
      'user-renato',
      'Prof. Renato (Coordenação)',
      'edital-monitoria-2026-2.pdf',
      '/api/files/edital-monitoria-2026-2.pdf',
      '1.4 MB',
      '2026-09-14T09:12:00'
    );
    // ... [Manti apenas o primeiro aviso semeado para simplificar, 
    // mas se já tiver corrido antes, os dados antigos continuam no SQLite]
  }
}

seedDatabase();

// Métodos de Repositório para o Backend
export const dbRepository = {
  // Usuários (Continua Síncrono no SQLite)
  findUserByEmail(email) {
    return db
      .prepare('SELECT * FROM usuarios WHERE LOWER(email_institucional) = LOWER(?)')
      .get(email.trim());
  },

  findUserById(id) {
    return db.prepare('SELECT * FROM usuarios WHERE id_usuario = ?').get(id);
  },

  createUser({ id_usuario, nome, email_institucional, perfil, cargo, avatar, senha_hash, salt }) {
    db.prepare(`
      INSERT INTO usuarios (id_usuario, nome, email_institucional, perfil, cargo, avatar, senha_hash, salt, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id_usuario,
      nome,
      email_institucional.toLowerCase().trim(),
      perfil,
      cargo,
      avatar,
      senha_hash,
      salt,
      new Date().toISOString()
    );
    return this.findUserById(id_usuario);
  },

  listUsers() {
    return db
      .prepare(
        'SELECT id_usuario, nome, email_institucional, perfil, cargo, avatar, created_at FROM usuarios'
      )
      .all();
  },

  // Avisos (Continua Síncrono no SQLite)
  listAvisos({ categoria, busca } = {}) {
    let sql = 'SELECT * FROM avisos';
    const params = [];
    const conditions = [];

    if (categoria && categoria !== 'Todos') {
      conditions.push('categoria = ?');
      params.push(categoria);
    }

    if (busca && busca.trim()) {
      conditions.push('(titulo LIKE ? OR conteudo LIKE ? OR local_bloco LIKE ?)');
      const term = `%${busca.trim()}%`;
      params.push(term, term, term);
    }

    if (conditions.length > 0) {
      sql += ' WHERE ' + conditions.join(' AND ');
    }

    sql += ' ORDER BY data_publicacao DESC';
    return db.prepare(sql).all(...params);
  },

  findAvisoById(id) {
    return db.prepare('SELECT * FROM avisos WHERE id_aviso = ?').get(id);
  },

  createAviso(aviso) {
    db.prepare(`
      INSERT INTO avisos (id_aviso, titulo, conteudo, categoria, local_bloco, id_autor, nome_autor, nome_anexo, url_anexo, tamanho_anexo, data_publicacao)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      aviso.id_aviso,
      aviso.titulo,
      aviso.conteudo,
      aviso.categoria,
      aviso.local_bloco,
      aviso.id_autor,
      aviso.nome_autor,
      aviso.nome_anexo || null,
      aviso.url_anexo || null,
      aviso.tamanho_anexo || null,
      aviso.data_publicacao || new Date().toISOString()
    );
    return this.findAvisoById(aviso.id_aviso);
  },

  updateAviso(id, updates) {
    const current = this.findAvisoById(id);
    if (!current) return null;

    db.prepare(`
      UPDATE avisos SET
        titulo = ?, conteudo = ?, categoria = ?, local_bloco = ?, nome_anexo = ?, url_anexo = ?, tamanho_anexo = ?
      WHERE id_aviso = ?
    `).run(
      updates.titulo ?? current.titulo,
      updates.conteudo ?? current.conteudo,
      updates.categoria ?? current.categoria,
      updates.local_bloco ?? current.local_bloco,
      updates.nome_anexo !== undefined ? updates.nome_anexo : current.nome_anexo,
      updates.url_anexo !== undefined ? updates.url_anexo : current.url_anexo,
      updates.tamanho_anexo !== undefined ? updates.tamanho_anexo : current.tamanho_anexo,
      id
    );
    return this.findAvisoById(id);
  },

  deleteAviso(id) {
    return db.prepare('DELETE FROM avisos WHERE id_aviso = ?').run(id);
  },

  // -------------------------------------------------------------
  // Ocorrências (AGORA ASSÍNCRONO NO DYNAMODB)
  // -------------------------------------------------------------
  async listOcorrencias({ id_solicitante, status, busca } = {}) {
    // Scan simples. Para produção com muitos dados, recomenda-se GSIs e QueryCommand.
    const { Items } = await docClient.send(new ScanCommand({ TableName: OCORRENCIAS_TABLE }));
    let ocorrencias = Items || [];

    if (id_solicitante) {
      ocorrencias = ocorrencias.filter(o => o.id_solicitante === id_solicitante);
    }
    if (status && status !== 'TODOS') {
      ocorrencias = ocorrencias.filter(o => o.status === status);
    }
    if (busca && busca.trim()) {
      const term = busca.trim().toLowerCase();
      ocorrencias = ocorrencias.filter(o =>
        (o.titulo?.toLowerCase().includes(term)) ||
        (o.descricao?.toLowerCase().includes(term)) ||
        (o.local_bloco?.toLowerCase().includes(term)) ||
        (o.nome_solicitante?.toLowerCase().includes(term))
      );
    }

    // Ordenação decrescente pela data de registro
    return ocorrencias.sort((a, b) => new Date(b.data_registro) - new Date(a.data_registro));
  },

  async findOcorrenciaById(id) {
    const { Item } = await docClient.send(new GetCommand({
      TableName: OCORRENCIAS_TABLE,
      Key: { id }
    }));
    return Item;
  },

  async createOcorrencia(oco) {
    const now = new Date().toISOString();
    const item = {
      id: oco.id_ocorrencia, // Chave primária no DynamoDB (Partition Key = "id")
      id_ocorrencia: oco.id_ocorrencia, // Mantido para compatibilidade com o frontend
      titulo: oco.titulo,
      descricao: oco.descricao,
      categoria: oco.categoria,
      local_bloco: oco.local_bloco,
      status: 'ABERTA',
      id_solicitante: oco.id_solicitante,
      nome_solicitante: oco.nome_solicitante,
      url_foto: oco.url_foto || null,
      parecer_atendimento: null,
      data_registro: now,
      data_atualizacao: now
    };

    await docClient.send(new PutCommand({
      TableName: OCORRENCIAS_TABLE,
      Item: item
    }));
    
    return item;
  },

  async updateOcorrenciaStatus(id, { status, parecer_atendimento }) {
    const now = new Date().toISOString();
    
    let updateExpression = "set #st = :s, data_atualizacao = :d";
    let expressionAttributeNames = { "#st": "status" };
    let expressionAttributeValues = { ":s": status, ":d": now };

    if (parecer_atendimento !== undefined) {
      updateExpression += ", parecer_atendimento = :p";
      expressionAttributeValues[":p"] = parecer_atendimento;
    }

    const { Attributes } = await docClient.send(new UpdateCommand({
      TableName: OCORRENCIAS_TABLE,
      Key: { id },
      UpdateExpression: updateExpression,
      ExpressionAttributeNames: expressionAttributeNames,
      ExpressionAttributeValues: expressionAttributeValues,
      ReturnValues: "ALL_NEW"
    }));
    
    return Attributes;
  },

  async deleteOcorrencia(id) {
    await docClient.send(new DeleteCommand({
      TableName: OCORRENCIAS_TABLE,
      Key: { id }
    }));
    return { success: true };
  }
};