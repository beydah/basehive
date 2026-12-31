# Postgres 17 + pgvector + hypopg. The superuser can only be reached from inside the container (unix socket).
FROM postgres:17.12-bookworm
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl postgresql-17-pgvector postgresql-17-hypopg \
 && rm -rf /var/lib/apt/lists/*
# vector is marked as trusted: basehive_admin can install it into another schema if needed (moving from Supabase)
RUN grep -q '^trusted' /usr/share/postgresql/17/extension/vector.control || echo 'trusted = true' >> /usr/share/postgresql/17/extension/vector.control
COPY postgresql.conf pg_hba.conf roles.sql project.sql index_advisor.sql setup.sh entrypoint.sh /basehive/
RUN touch /basehive/pg_ident.conf && sed -i 's/\r$//' /basehive/* && chmod 755 /basehive/*.sh && chmod 644 /basehive/*.conf /basehive/*.sql
ENTRYPOINT ["/basehive/entrypoint.sh"]
CMD ["postgres", "-c", "config_file=/basehive/postgresql.conf"]
HEALTHCHECK --interval=10s --timeout=5s --start-period=60s --retries=6 \
  CMD test -f /tmp/basehive-ready && gosu postgres psql -qXAt -d postgres -c 'select 1' >/dev/null
