// Dimensionless art controls. 1.0 is the originally validated maximum.
export const MAX_TENSION=1.45;
export const limitTension=(x)=>Math.max(0,Math.min(MAX_TENSION,x));
