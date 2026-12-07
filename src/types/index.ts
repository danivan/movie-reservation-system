export enum Role {
  USER = 'user',
  ADMIN = 'admin',
}

// What JwtStrategy.validate puts on req.user; read it with @CurrentUser().
export interface AuthUser {
  id: number;
  username: string;
  isAdmin: boolean;
}

export enum ReservationStatus {
  CONFIRMED = 'confirmed',
  CANCELLED = 'cancelled',
}

export enum Genre {
  ACTION = 'action',
  ANIMATION = 'animation',
  COMEDY = 'comedy',
  DOCUMENTARY = 'documentary',
  DRAMA = 'drama',
  HORROR = 'horror',
  ROMANCE = 'romance',
  SCI_FI = 'sci-fi',
  THRILLER = 'thriller',
}
