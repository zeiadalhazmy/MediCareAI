"""Offline design prototype tests. Start python -m http.server 8765 in this directory."""
from pathlib import Path
import os
from playwright.sync_api import sync_playwright

BASE = "http://127.0.0.1:8765"
OUT = Path("screenshots")
OUT.mkdir(exist_ok=True)
with sync_playwright() as pw:
    browser = pw.chromium.launch(executable_path=os.environ.get("CHROMIUM_PATH"), args=["--no-sandbox"])
    for width, height, key in [(1280, 900, "desktop"), (360, 800, "mobile")]:
        p = browser.new_page(viewport={"width": width, "height": height}, reduced_motion="reduce")
        errors = []
        p.on("pageerror", lambda e: errors.append(str(e)))
        p.goto(BASE)
        assert p.locator("nav [aria-current=page]").inner_text() == "الروبوت"
        def fit():
            assert p.evaluate("document.documentElement.scrollWidth <= innerWidth"), key
        fit()
        p.screenshot(path=OUT/f"{key}-robot.png",full_page=True)
        p.get_by_role("button",name="كتم الصوت التجريبي").click()
        assert p.locator(".robot").get_attribute("data-motion")=="muted"
        p.get_by_role("button",name="إلغاء الكتم التجريبي").click()
        p.get_by_role("button",name="استماع",exact=True).click()
        assert p.locator(".robot").get_attribute("data-motion")=="listen"
        p.get_by_role("button",name="تحدث",exact=True).click()
        assert p.locator(".robot").get_attribute("data-motion")=="speak"
        p.locator('nav [data-page=home]').click();fit()
        p.screenshot(path=OUT/f"{key}-home.png",full_page=True)
        p.get_by_role("button",name="فحص كامل").click()
        assert p.locator(".steps .active").inner_text().endswith("الكشف عن وجود جسم")
        p.get_by_role("button",name="محاكاة قراءة ناقصة").click()
        assert p.locator(".steps .active").inner_text().endswith("الكشف عن وجود جسم")
        p.get_by_role("button",name="محاكاة وصول قراءة ناجحة").click()
        assert p.locator(".steps .active").inner_text().endswith("قياس النبض والأكسجين")
        p.get_by_role("button",name="محاكاة وصول قراءة ناجحة").click()
        assert p.locator(".steps .active").inner_text().endswith("قياس حرارة السطح")
        assert p.locator(".float-result").inner_text().find("72 bpm")>=0
        fit();p.screenshot(path=OUT/f"{key}-exam.png",full_page=True)
        p.get_by_role("button",name="محاكاة وصول قراءة ناجحة").click()
        p.get_by_role("button",name="حفظ النتيجة التجريبية").click()
        assert p.locator(".metric").count()==3
        assert "34.2" in p.locator(".record").inner_text()
        fit();p.screenshot(path=OUT/f"{key}-results.png",full_page=True)
        p.locator('nav [data-page=chat]').click()
        p.get_by_role("textbox",name="رسالتك").fill("<img src=x onerror=alert(1)>")
        p.get_by_role("button",name="إرسال").click()
        assert p.locator(".message.user").inner_text()=="<img src=x onerror=alert(1)>"
        assert p.locator(".message.user img").count()==0
        assert "34.2" not in p.locator(".messages").inner_text()
        fit();p.screenshot(path=OUT/f"{key}-chat.png",full_page=True)
        p.locator('nav [data-page=settings]').click()
        p.get_by_role("checkbox",name="تقليل الحركة").check()
        assert p.locator("html").evaluate("(el)=>el.classList.contains('reduced')")
        fit();p.screenshot(path=OUT/f"{key}-settings.png",full_page=True)
        p.get_by_role("button",name="عرض").click()
        assert "أسماء أعضاء الفريق" in p.locator("main").inner_text();fit()
        p.locator('nav [data-page=home]').click()
        p.get_by_role("button",name="قياس الحرارة").click()
        p.get_by_role("button",name="محاكاة وصول قراءة ناجحة").click()
        assert p.locator(".steps li").count()==2
        assert p.locator(".steps .active").inner_text().endswith("قياس حرارة السطح")
        p.get_by_role("button",name="تجاوز هذه الخطوة").click()
        p.get_by_role("button",name="حفظ النتيجة التجريبية").click()
        assert "فحص جزئي" in p.locator(".record").first.inner_text()
        p.locator('nav [data-page=home]').click()
        p.get_by_role("button",name="قياس الأكسجين").click()
        p.get_by_role("button",name="إلغاء الفحص",exact=True).click()
        p.get_by_role("button",name="متابعة الفحص").click()
        assert p.locator(".steps .active").count()==1
        p.get_by_role("button",name="إلغاء الفحص",exact=True).click()
        p.get_by_role("button",name="نعم، إلغاء").click()
        assert p.locator(".steps").count()==0
        p.locator('nav [data-page=results]').click()
        assert p.locator(".record").count()==2
        assert not errors,errors
        print(f"PASS {key}: navigation, avatar states, sequential/individual exam, retry, skip, cancellation, local results, escaped text, reduced motion, no horizontal overflow")
        p.close()
    browser.close()
