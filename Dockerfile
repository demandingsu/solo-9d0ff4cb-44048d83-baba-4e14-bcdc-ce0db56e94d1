FROM node:22-alpine

WORKDIR /app

# 零运行时依赖（仅使用 Node 内置模块），无需 npm install
COPY package.json ./
COPY server ./server
COPY public ./public

ENV NODE_ENV=production \
    PORT=8080 \
    TZ=Asia/Shanghai \
    DATA_DIR=/app/data

# 运行时数据（本地样例与已入队底图）；声明为卷避免容器重建时丢失已入队底图
RUN mkdir -p /app/data
VOLUME ["/app/data"]

EXPOSE 8080

HEALTHCHECK --interval=5s --timeout=3s --start-period=2s --retries=12 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/api/health').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

# 前台运行，便于 Docker 日志与 SIGTERM 优雅关闭
CMD ["node", "server/index.js"]
