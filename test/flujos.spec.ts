import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import type { Reflector } from '@nestjs/core';
import { validate } from 'class-validator';
import { EstadoRecorrido } from '../src/generated/prisma/client.js';
import type { PrismaService } from '../src/prisma/prisma.service.js';
import { AuthService } from '../src/auth/autenticacion.service.js';
import { PermissionsGuard } from '../src/autorizacion/permisos.guard.js';
import { FiltroFechaDto } from '../src/estadisticas/dto/filtro-fecha.dto.js';
import { RecompensasService } from '../src/recompensas/recompensas.service.js';
import { RecorridosService } from '../src/recorridos/recorridos.service.js';

function prismaMock(mock: object): PrismaService {
  return mock as unknown as PrismaService;
}

test('login normaliza el correo y emite JWT solo con credenciales válidas', async () => {
  let emailConsultado = '';
  const prisma = prismaMock({
    usuario: {
      findUnique: async ({ where }: { where: { email: string } }) => {
        emailConsultado = where.email;
        return {
          id: 7,
          email: 'usuario@ejemplo.test',
          passwordHash: 'hash-valido',
        };
      },
    },
  });
  const passwords = {
    hash: async () => 'hash-dummy',
    verify: async (password: string, hash: string) =>
      password === 'secreto' && hash === 'hash-valido',
  };
  const jwt = { signAsync: async () => 'token-firmado' };
  const service = new AuthService(
    prisma,
    passwords as never,
    jwt as never,
  );

  const token = await service.login({
    email: ' USUARIO@EJEMPLO.TEST ',
    password: 'secreto',
  });

  assert.equal(emailConsultado, 'usuario@ejemplo.test');
  assert.equal(token.access_token, 'token-firmado');
  assert.equal(token.token_type, 'Bearer');

  await assert.rejects(
    service.login({ email: 'usuario@ejemplo.test', password: 'incorrecta' }),
    UnauthorizedException,
  );
});

test('el guard permite roles con permiso y rechaza los demás', async () => {
  let permisoDisponible = true;
  const reflector = {
    getAllAndOverride: () => ['recorridos:propios'],
  };
  const prisma = prismaMock({
    usuario: {
      findUnique: async () => ({
        rol: {
          permisos: permisoDisponible
            ? [{ permiso: { clave: 'recorridos:propios' } }]
            : [],
        },
      }),
    },
  });
  const guard = new PermissionsGuard(reflector as never, prisma);
  const context = {
    getHandler: () => undefined,
    getClass: () => undefined,
    switchToHttp: () => ({
      getRequest: () => ({ usuario: { sub: 1 } }),
    }),
  } as unknown as ExecutionContext;

  assert.equal(await guard.canActivate(context), true);
  permisoDisponible = false;
  await assert.rejects(guard.canActivate(context), ForbiddenException);

  const usuarioInexistente = new PermissionsGuard(
    reflector as never,
    prismaMock({ usuario: { findUnique: async () => null } }),
  );
  await assert.rejects(
    usuarioInexistente.canActivate(context),
    UnauthorizedException,
  );
});

test('sellar rechaza una parada fuera de orden sin crear el sello', async () => {
  let selloCreado = false;
  const tx = {
    recorrido: {
      findFirst: async () => ({
        estado: EstadoRecorrido.EN_CURSO,
        sellos: [],
        ruta: {
          paradas: [
            {
              orden: 1,
              lugarId: 10,
              lugar: { sucursales: [{ id: 4, lugarId: 10 }] },
            },
          ],
          recompensa: null,
        },
      }),
    },
    sello: { create: async () => (selloCreado = true) },
  };
  const prisma = prismaMock({
    $transaction: async (callback: (transaction: typeof tx) => unknown) =>
      callback(tx),
  });
  const service = new RecorridosService(prisma);

  await assert.rejects(
    service.sellar(1, 2, { lugarId: 11 }),
    ConflictException,
  );
  assert.equal(selloCreado, false);
});

test('sellar la última parada completa el recorrido y genera recompensa', async () => {
  const operaciones: string[] = [];
  const tx = {
    recorrido: {
      findFirst: async () => ({
        estado: EstadoRecorrido.EN_CURSO,
        sellos: [],
        ruta: {
          paradas: [
            {
              orden: 1,
              lugarId: 10,
              lugar: { sucursales: [{ id: 4, lugarId: 10 }] },
            },
          ],
          recompensa: { id: 3, diasVigencia: 30 },
        },
      }),
      update: async () => {
        operaciones.push('recorrido-completado');
      },
    },
    sello: {
      create: async () => {
        operaciones.push('sello-creado');
        return { id: 5 };
      },
    },
    recompensaOtorgada: {
      create: async () => {
        operaciones.push('recompensa-generada');
        return { id: 6 };
      },
    },
  };
  const prisma = prismaMock({
    $transaction: async (callback: (transaction: typeof tx) => unknown) =>
      callback(tx),
  });
  const service = new RecorridosService(prisma);

  const resultado = await service.sellar(1, 2, { lugarId: 10 });

  assert.deepEqual(operaciones, [
    'sello-creado',
    'recorrido-completado',
    'recompensa-generada',
  ]);
  assert.equal(resultado.completado, true);
});

test('canjear valida y actualiza dentro de una transacción', async () => {
  let operacionesEnTransaccion = false;
  const tx = {
    usuario: {
      findUnique: async () => ({ rol: { nombre: 'ADMIN' } }),
    },
    recompensaOtorgada: {
      findFirst: async () => ({
        id: 9,
        canjeada: false,
        fechaVencimiento: new Date(Date.now() + 60_000),
        recompensa: {
          lugares: [{ lugar: { sucursales: [{ id: 4 }] } }],
        },
      }),
      updateMany: async () => {
        operacionesEnTransaccion = true;
        return { count: 1 };
      },
      findUniqueOrThrow: async () => ({ id: 9, canjeada: true }),
    },
  };
  const prisma = prismaMock({
    $transaction: async (callback: (transaction: typeof tx) => unknown) =>
      callback(tx),
  });

  const canje = await new RecompensasService(prisma).entregar(9, 1);

  assert.equal(operacionesEnTransaccion, true);
  assert.deepEqual(canje, { id: 9, canjeada: true });
});

test('canjear rechaza conflictos detectados por la actualización condicional', async () => {
  const tx = {
    usuario: { findUnique: async () => ({ rol: { nombre: 'ADMIN' } }) },
    recompensaOtorgada: {
      findFirst: async () => ({
        id: 9,
        canjeada: false,
        fechaVencimiento: new Date(Date.now() + 60_000),
        recompensa: { lugares: [] },
      }),
      updateMany: async () => ({ count: 0 }),
      findUniqueOrThrow: async () => ({ id: 9 }),
    },
  };
  const prisma = prismaMock({
    $transaction: async (callback: (transaction: typeof tx) => unknown) =>
      callback(tx),
  });

  await assert.rejects(
    new RecompensasService(prisma).entregar(9, 1),
    ConflictException,
  );
});

test('un LOCAL solo busca canjes de su lugar y sucursal autorizada', async () => {
  let filtroConsultado: Record<string, unknown> | undefined;
  const tx = {
    usuario: { findUnique: async () => ({ rol: { nombre: 'LOCAL' } }) },
    recompensaOtorgada: {
      findFirst: async ({ where }: { where: Record<string, unknown> }) => {
        filtroConsultado = where;
        return null;
      },
    },
  };
  const prisma = prismaMock({
    $transaction: async (callback: (transaction: typeof tx) => unknown) =>
      callback(tx),
  });

  await assert.rejects(
    new RecompensasService(prisma).entregar(9, 12, 4),
    NotFoundException,
  );
  assert.deepEqual(filtroConsultado, {
    id: 9,
    recompensa: {
      lugares: {
        some: {
          lugar: {
            propietarioId: 12,
            sucursales: { some: { id: 4, activa: true } },
          },
        },
      },
    },
  });
});

test('canjear rechaza una recompensa ya canjeada antes de actualizarla', async () => {
  let actualizacionIntentada = false;
  const tx = {
    usuario: { findUnique: async () => ({ rol: { nombre: 'ADMIN' } }) },
    recompensaOtorgada: {
      findFirst: async () => ({
        id: 9,
        canjeada: true,
        fechaVencimiento: new Date(Date.now() + 60_000),
        recompensa: { lugares: [] },
      }),
      updateMany: async () => {
        actualizacionIntentada = true;
        return { count: 1 };
      },
    },
  };
  const prisma = prismaMock({
    $transaction: async (callback: (transaction: typeof tx) => unknown) =>
      callback(tx),
  });

  await assert.rejects(
    new RecompensasService(prisma).entregar(9, 1),
    ConflictException,
  );
  assert.equal(actualizacionIntentada, false);
});

test('los filtros de estadísticas requieren zona horaria explícita', async () => {
  const utc = Object.assign(new FiltroFechaDto(), {
    desde: '2026-01-01T00:00:00.000Z',
  });
  const offset = Object.assign(new FiltroFechaDto(), {
    hasta: '2026-01-01T00:00:00-04:00',
  });
  const sinZona = Object.assign(new FiltroFechaDto(), {
    desde: '2026-01-01T00:00:00',
  });

  assert.deepEqual(await validate(utc), []);
  assert.deepEqual(await validate(offset), []);
  assert.ok((await validate(sinZona)).length > 0);
});
