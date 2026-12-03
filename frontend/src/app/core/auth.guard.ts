import { inject } from '@angular/core';
import { CanActivateFn, Router } from '@angular/router';
import { map } from 'rxjs';
import { AuthService } from './auth.service';
import { FeatureKey } from './models';

export const authGuard: CanActivateFn = (_, state) => {
  const auth = inject(AuthService);
  const router = inject(Router);
  return auth.ensure().pipe(
    map((ok) => {
      if (!ok) return router.createUrlTree(['/login'], { queryParams: { next: state.url === '/' ? null : state.url } });
      return auth.user()?.must_change_password ? router.createUrlTree(['/change-password']) : true;
    }),
  );
};

/** On master the super admin only has tenants, platform notices and his own account. */
export const tenantGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  return !auth.onMaster() || inject(Router).createUrlTree(['/settings/tenants']);
};

export const adminGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  return auth.isAdmin() || inject(Router).createUrlTree(['/']);
};

/** Admins and project admins. */
export const projectGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  return auth.isAdmin() || auth.adminProjects().length > 0 || inject(Router).createUrlTree(['/']);
};

export const superGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  return auth.onMaster() || inject(Router).createUrlTree(['/']);
};

/** Admins, or users an admin shared this feature with. */
export const featureGuard = (feature: FeatureKey): CanActivateFn => () => {
  const auth = inject(AuthService);
  return auth.has(feature) || inject(Router).createUrlTree(['/']);
};

/** Admins and contributors (users who can change services in some project). */
export const editGuard: CanActivateFn = () => {
  const auth = inject(AuthService);
  return auth.canEdit() || inject(Router).createUrlTree(['/']);
};
