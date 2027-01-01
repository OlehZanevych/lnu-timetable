package org.lnu.timetable.security;

import org.springframework.stereotype.Component;
import reactor.core.publisher.Mono;

/**
 * Who an {@code Authorization} header belongs to. One answer for both ways into this service: the
 * GraphQL endpoint, through {@link AuthenticationGraphQlInterceptor}, and the plain HTTP one that
 * receives uploaded files ({@code org.lnu.timetable.media.MediaController}).
 */
@Component
public class TokenAuthenticator {

    /**
     * Exactly one of three things: a caller; a reason the presented token is no good; or neither, when
     * no token was presented at all — which is being anonymous, not a failure.
     */
    public record Outcome(Principal principal, AuthFailure failure) {
        static final Outcome ANONYMOUS = new Outcome(null, null);
    }

    private final JwtService jwtService;
    private final PermissionRepository permissionRepository;

    public TokenAuthenticator(JwtService jwtService, PermissionRepository permissionRepository) {
        this.jwtService = jwtService;
        this.permissionRepository = permissionRepository;
    }

    /** @param authorization the header's value, or null when the request has none */
    public Mono<Outcome> authenticate(String authorization) {
        String token = bearerToken(authorization);
        if (token == null) return Mono.just(Outcome.ANONYMOUS);

        JwtService.TokenResult parsed = jwtService.parse(token);
        if (!parsed.isValid()) return Mono.just(new Outcome(null, parsed.failure()));

        // The token is good; the account behind it may still have been deleted or deactivated
        // since it was issued, which is just as much a reason to send the client back to /login.
        return permissionRepository.findUserById(parsed.userId())
            .filter(PermissionRepository.UserRow::active)
            .map(u -> new Outcome(new Principal(u.id(), u.email(), u.firstName(), u.lastName(),
                u.mustChangePassword(), u.lecturerId(), u.studentId()), null))
            .defaultIfEmpty(new Outcome(null, AuthFailure.ACCOUNT_DISABLED));
    }

    private static String bearerToken(String header) {
        if (header == null || !header.startsWith("Bearer ")) return null;
        String token = header.substring("Bearer ".length()).trim();
        return token.isEmpty() ? null : token;
    }
}
