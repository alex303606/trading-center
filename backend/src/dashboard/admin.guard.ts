import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';

// Optional admin token: when ADMIN_TOKEN is set in .env, mutating endpoints require
// an X-Admin-Token header. Unset, the API stays local-only (bound to 127.0.0.1).
@Injectable()
export class AdminGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const token = process.env.ADMIN_TOKEN;
    if (!token) return true;
    const request = context.switchToHttp().getRequest<{ headers: Record<string, unknown> }>();
    if (request.headers['x-admin-token'] === token) return true;
    throw new UnauthorizedException('Неверный X-Admin-Token');
  }
}
