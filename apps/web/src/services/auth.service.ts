import { api, ApiError } from './api';
import type { User, Organization, OrgRole } from '@librediary/shared';

export interface OrgMembership {
  organizationId: string;
  role: OrgRole;
}

export interface AuthResponse {
  user: User;
  organizations: Organization[];
  memberships: OrgMembership[];
  /** The largest sealed entry that the server takes. An older server does not send it. */
  e2eeEntryMaxBytes?: number;
}

export interface LoginInput {
  email: string;
  password: string;
}

export interface RegisterInput {
  email: string;
  password: string;
  name?: string;
  inviteToken: string;
}

export interface SessionInfo {
  id: string;
  userAgent: string | null;
  ipAddress: string | null;
  lastActiveAt: string;
  createdAt: string;
  isCurrent: boolean;
}

export interface InviteInfo {
  email: string;
  organization: {
    name: string;
    logoUrl: string | null;
  };
}

export const authService = {
  /**
   * Login with email and password
   */
  async login(input: LoginInput): Promise<AuthResponse> {
    return api.post<AuthResponse>('/auth/login', input);
  },

  /**
   * Register with invite token
   */
  async register(input: RegisterInput): Promise<AuthResponse> {
    return api.post<AuthResponse>('/auth/register', input);
  },

  /**
   * Logout and destroy session
   */
  async logout(): Promise<void> {
    await api.post<{ message: string }>('/auth/logout');
  },

  /**
   * Get current user data
   */
  async getCurrentUser(): Promise<AuthResponse> {
    return api.get<AuthResponse>('/auth/me');
  },

  /**
   * Verify email with token
   */
  async verifyEmail(token: string): Promise<{ user: User; message: string }> {
    return api.post<{ user: User; message: string }>('/auth/verify-email', { token });
  },

  /**
   * Resend verification email
   */
  async resendVerificationEmail(): Promise<{ message: string }> {
    return api.post<{ message: string }>('/auth/resend-verification');
  },

  /**
   * Request password reset
   */
  async forgotPassword(email: string): Promise<{ message: string }> {
    return api.post<{ message: string }>('/auth/forgot-password', { email });
  },

  /**
   * Reset password with token
   */
  async resetPassword(token: string, password: string): Promise<{ message: string }> {
    return api.post<{ message: string }>('/auth/reset-password', { token, password });
  },

  /**
   * Get active sessions
   */
  async getSessions(): Promise<{ sessions: SessionInfo[] }> {
    return api.get<{ sessions: SessionInfo[] }>('/auth/sessions');
  },

  /**
   * Revoke a session
   */
  async revokeSession(sessionId: string): Promise<{ message: string }> {
    return api.delete<{ message: string }>(`/auth/sessions/${sessionId}`);
  },

  /**
   * Update current user's profile
   */
  async updateProfile(data: { name?: string; locale?: string }): Promise<{ user: User }> {
    return api.patch<{ user: User }>('/auth/profile', data);
  },

  /**
   * Mark onboarding as completed
   */
  async completeOnboarding(): Promise<{ user: User }> {
    return api.patch<{ user: User }>('/auth/onboarding');
  },

  /**
   * Change password for authenticated user
   */
  async changePassword(currentPassword: string, newPassword: string): Promise<{ message: string }> {
    return api.post<{ message: string }>('/auth/change-password', {
      currentPassword,
      newPassword,
    });
  },

  /**
   * Change email for authenticated user (requires password)
   */
  async changeEmail(newEmail: string, password: string): Promise<{ user: User }> {
    return api.patch<{ user: User }>('/auth/email', { newEmail, password });
  },

  /**
   * Accept an invite for an already-authenticated user
   */
  async acceptInvite(inviteToken: string): Promise<Omit<AuthResponse, 'user'>> {
    return api.post<Omit<AuthResponse, 'user'>>('/auth/accept-invite', { inviteToken });
  },

  /**
   * Get invite info by token
   */
  async getInvite(token: string): Promise<InviteInfo> {
    return api.get<InviteInfo>(`/auth/invite/${token}`);
  },
};

export { ApiError };
