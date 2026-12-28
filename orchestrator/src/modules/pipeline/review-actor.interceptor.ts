import { type CallHandler, type ExecutionContext, Injectable, type NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import type { SessionUser } from '../auth/session.service';
import { reviewActor } from './review-log';

// Carries the signed-in person (set by AuthGuard) to wherever a review decision is saved.
@Injectable()
export class ReviewActorInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    const user = context.switchToHttp().getRequest<{ user?: SessionUser }>().user;
    if (!user) return next.handle();
    return new Observable((subscriber) => reviewActor.run({ userId: user.userId, userName: user.displayName }, () => next.handle().subscribe(subscriber)));
  }
}
