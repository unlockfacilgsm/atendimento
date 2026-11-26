export class AppError extends Error {
  constructor(public status: number, public code: string, message: string, public details?: unknown) {
    super(message);
  }
}

export const badRequest = (message: string, details?: unknown) => new AppError(400, 'bad_request', message, details);
export const unauthorized = (message = 'Faça login novamente.') => new AppError(401, 'unauthorized', message);
export const forbidden = (message = 'Você não tem permissão para esta ação.', code = 'forbidden') => new AppError(403, code, message);
export const notFound = (message = 'Não encontrado.') => new AppError(404, 'not_found', message);
export const conflict = (message: string, code = 'conflict') => new AppError(409, code, message);
export const limitReached = (message: string) => new AppError(402, 'plan_limit', message);
