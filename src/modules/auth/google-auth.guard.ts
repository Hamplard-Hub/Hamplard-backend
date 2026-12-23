import { Injectable, UnauthorizedException } from '@nestjs/common';
import { AuthGuard } from '@nestjs/passport';
import { ExecutionContext } from '@nestjs/common';
import { Request, Response } from 'express';
import { GoogleAuthService } from './google-auth.service';

@Injectable()
export class GoogleAuthGuard extends AuthGuard('google') {
  constructor(private readonly googleAuth: GoogleAuthService) {
    super();
  }

  getAuthenticateOptions(_context: ExecutionContext) {
    // state is injected per-request inside canActivate; this method only
    // provides the static options used by Passport for the non-callback leg.
    return {};
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    // Bail out before Passport runs: the 'google' strategy is not registered when disabled.
    this.googleAuth.assertEnabled();

    const request = context.switchToHttp().getRequest<Request & { _googleOAuthState?: string }>();

    if (!request.path.endsWith('/callback')) {
      // --- Initiate leg: generate and store a state token ---
      const state = await this.googleAuth.createOAuthState();
      const response = context.switchToHttp().getResponse<Response>();
      response.cookie('google_oauth_state', state, {
        httpOnly: true,
        sameSite: 'lax',
        secure: request.secure,
        maxAge: 5 * 60 * 1000,
      });
      // Pass state to Passport so it is forwarded in the redirect URL.
      request._googleOAuthState = state;
      return super.canActivate(context) as Promise<boolean>;
    }

    // --- Callback leg: validate and consume the state ---
    const state = request.query?.state;
    const cookies = this.parseCookies(request.headers.cookie);
    if (
      typeof state !== 'string' ||
      cookies.google_oauth_state !== state ||
      !(await this.googleAuth.consumeOAuthState(state))
    ) {
      throw new UnauthorizedException('Invalid or expired Google OAuth state');
    }
    context.switchToHttp().getResponse<Response>().clearCookie('google_oauth_state');

    return super.canActivate(context) as Promise<boolean>;
  }

  private parseCookies(header?: string): Record<string, string> {
    return (header ?? '').split(';').reduce((cookies, part) => {
      const separator = part.indexOf('=');
      if (separator === -1) return cookies;
      const name = part.slice(0, separator).trim();
      const value = part.slice(separator + 1).trim();
      if (name) cookies[name] = decodeURIComponent(value);
      return cookies;
    }, {} as Record<string, string>);
  }
}