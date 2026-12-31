FROM node:22-alpine

WORKDIR /app
ENV NODE_ENV=production

COPY package.json server.cjs ./
COPY lib ./lib
COPY vendor ./vendor

RUN mkdir -p /app/data && chown -R node:node /app

USER node

EXPOSE 17861 17862/udp 17863

HEALTHCHECK --interval=20s --timeout=5s --retries=5 --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.LISTEN_PORT||17861)+'/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "server.cjs"]
