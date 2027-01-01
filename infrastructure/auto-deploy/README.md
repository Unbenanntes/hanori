# 自动部署（预构建镜像 + Docker Compose）

`main` 上的提交通过 CI 后，GitHub 构建镜像，再把 `production` 分支移到这个提交。服务器每 3 分钟检查一次 `production`，发现新版本就自己拉取并更新。

GitHub 不连接服务器：仓库里不存 SSH 密钥，服务器也不用为此开放端口。

```text
合并到 main → CI → deploy.yml 构建镜像 → 批准 → production 分支
                                                      ↑ 每 3 分钟检查
                                         服务器 hanori-deploy
```

适用于用 `docker-compose.prebuilt.yml` 部署、仓库是 git clone 的 x86_64 服务器。从源码构建的部署仍用 `scripts/update-production.sh`，Dokploy 仍用 `ci.yml` 里的流程；不要同时启用。

## GitHub 设置

按这个顺序做。设置 `DEPLOY_URL` 之前，`deploy.yml` 什么都不会做。

1. 新建 environment `production`：Required reviewers 填负责批准的人，Deployment branches 只允许 `main`。管理员默认可以跳过批准，要禁止就取消勾选 Allow administrators to bypass configured protection rules。
2. 给 `production` 分支加规则：禁止删除和强制推送，要求检查 `check` 通过。
3. 在服务器上装好脚本（见下一节）。
4. 新建仓库变量 `DEPLOY_URL`，值是面板地址，例如 `https://bot.example.com`。不要设置 `PRODUCTION_READY_URL`，那会启用 Dokploy 流程。
5. 在 Actions 里手动运行一次 Deploy。镜像构建完成后，把 `hanori` 和 `hanori-quote-worker` 两个 package 改成 Public，再批准。可见性只能在网页上改，改成 Public 后不能再改回；组织需要先允许公开 package。

之后每次合并到 `main` 都会自动构建，并停在批准这一步。在 Actions 里打开这次 Deploy，点 Review deployments 批准；不批准就不会上线。

能写入 `production` 分支的人等于能在服务器上以 root 运行代码。批准步骤只约束这个 workflow，不约束直接推送。

## 服务器安装

以 root 运行。先从要使用的提交里取出文件，检查内容后再安装：

```bash
cd /opt/hanori
git fetch origin main
for file in hanori-deploy.sh hanori-deploy.service hanori-deploy.timer; do
  git show "FETCH_HEAD:infrastructure/auto-deploy/$file" > "/root/$file"
done
less /root/hanori-deploy.sh

install -m 0755 /root/hanori-deploy.sh /usr/local/bin/hanori-deploy
install -m 0644 /root/hanori-deploy.service /root/hanori-deploy.timer /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now hanori-deploy.timer
```

脚本不会自己更新。仓库里的版本改动后，需要重新安装一次。

默认目录是 `/opt/hanori`，镜像来自 `ghcr.io/unbenanntes`。要改的话，用 `systemctl edit hanori-deploy.service` 设置 `HANORI_DIR`、`HANORI_DEPLOY_REGISTRY` 或 `HANORI_DEPLOY_BRANCH`。

## 一次更新做什么

1. 确认 `production` 是当前版本的向前更新，并且仓库文件没有被改过。
2. 切换仓库文件，更新 `.env` 里的 `HANORI_IMAGE_REGISTRY` 和 `HANORI_IMAGE_TAG`，其他设置不变。
3. 拉取自己构建的镜像。数据库和 caddy 的镜像不会因此升级。
4. 备份数据库到 `backups` 卷。
5. 重建有变化的容器，等待 `/api/health/ready` 报告新版本。

第 3、4 步失败时，运行中的版本不受影响，下次检查会再试。

第 5 步失败时，如果新版本没有新增数据库迁移，就自动退回上一个版本；如果有迁移，就停在原地等人处理，因为旧代码不一定能用新的数据库结构。失败的版本不会重复尝试，直到出现新提交或运行 `hanori-deploy --retry`。

更新时面板和 Bot 会中断十秒左右。旧备份不会自动删除。

## 常用命令

以 root 运行；用普通用户登录时，在命令前加 `sudo`。

```bash
journalctl -u hanori-deploy -n 100       # 查看更新记录
systemctl start hanori-deploy            # 立即检查一次
hanori-deploy --retry                    # 重试失败的版本
systemctl stop hanori-deploy.timer       # 暂停自动更新，重启后恢复
systemctl disable --now hanori-deploy.timer  # 一直停用
```

要撤回一个已上线的改动，在 `main` 上提交 revert，走同样的流程。
