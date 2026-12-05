import { useNavigate } from "react-router-dom";
import { Icon } from "@/components/ui/Icon";
import { Button } from "@/components/ui/Button";
import { Badge } from "@/components/ui/Badge";
import { usePermissions } from "@/hooks/usePermissions";
import { ROLE_LABELS } from "@/constants/roles";
import { NAV } from "@/components/shell/navigation";
import styles from "./UnauthorizedPage.module.css";

export function UnauthorizedPage() {
  const { role } = usePermissions();
  const navigate = useNavigate();

  return (
    <div className={styles.page}>
      <div className={styles.iconWrap}>
        <Icon name="shield" size={28} />
      </div>
      <h2 className={styles.title}>无权访问此页面</h2>
      <p className={styles.description}>
        您当前的角色 <Badge variant="outline">{ROLE_LABELS[role]}</Badge> 没有访问此功能的权限。
        如需获取权限，请联系项目管理员。
      </p>
      <Button variant="primary" onClick={() => navigate(NAV.overview.path)}>
        <Icon name="chevLeft" size={12} />
        返回首页
      </Button>
    </div>
  );
}
