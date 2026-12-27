// Run in JDK 17 source-file mode. ImageIO covers JPEG and PNG variants that
// the portable Node-only initializer cannot decode, without an npm install.
import java.awt.*;
import java.awt.geom.*;
import java.awt.image.BufferedImage;
import java.io.File;
import javax.imageio.ImageIO;
import javax.imageio.stream.ImageInputStream;

final class AndroidArtwork {
    private static BufferedImage read(File file) throws Exception {
        if (file.length() > 16 * 1024 * 1024) throw new Exception("Logo exceeds 16 MB");
        try (ImageInputStream input = ImageIO.createImageInputStream(file)) {
            var readers = ImageIO.getImageReaders(input);
            if (!readers.hasNext()) throw new Exception("Choose a PNG or JPEG logo");
            var reader = readers.next();
            try {
                reader.setInput(input);
                if (!reader.getFormatName().matches("(?i)png|jpeg")) throw new Exception("Choose PNG or JPEG");
                if (reader.getWidth(0) > 4096 || reader.getHeight(0) > 4096) throw new Exception("Logo exceeds 4096 pixels");
                return reader.read(0);
            } finally {
                reader.dispose();
            }
        }
    }

    private static Graphics2D draw(BufferedImage image) {
        var g = image.createGraphics();
        g.setRenderingHint(RenderingHints.KEY_ANTIALIASING, RenderingHints.VALUE_ANTIALIAS_ON);
        g.setRenderingHint(RenderingHints.KEY_INTERPOLATION, RenderingHints.VALUE_INTERPOLATION_BICUBIC);
        g.setRenderingHint(RenderingHints.KEY_TEXT_ANTIALIASING, RenderingHints.VALUE_TEXT_ANTIALIAS_ON);
        return g;
    }

    private static BufferedImage square(BufferedImage image, int size) {
        var copy = new BufferedImage(size, size, BufferedImage.TYPE_INT_ARGB);
        var g = draw(copy);
        int crop = Math.min(image.getWidth(), image.getHeight());
        int x = (image.getWidth() - crop) / 2, y = (image.getHeight() - crop) / 2;
        g.drawImage(image, 0, 0, size, size, x, y, x + crop, y + crop, null);
        g.dispose();
        return copy;
    }

    public static void main(String[] args) throws Exception {
        ImageIO.setUseCache(false);
        var icon = square(read(new File(args[0])), 1024);
        File store = new File(args[1]);
        ImageIO.write(icon, "png", new File(store, "normalized.png"));
        if (args.length == 2) return;
        var background = Color.decode(args[2]);
        var accent = Color.decode(args[3]);
        var ink = Color.decode(args[4]);
        String name = args[5];
        var font = Font.createFont(Font.TRUETYPE_FONT, new File(args[6]));
        if (font.canDisplayUpTo(name) >= 0) font = new Font(Font.SANS_SERIF, Font.BOLD, 56);
        var badge = square(icon, 512);
        ImageIO.write(badge, "png", new File(store, "icon-512.png"));
        var banner = new BufferedImage(1024, 500, BufferedImage.TYPE_INT_RGB);
        var g = draw(banner);
        g.setColor(background);
        g.fillRect(0, 0, 1024, 500);
        g.setPaint(new RadialGradientPaint(780, 250, 518, new float[]{0,1},
            new Color[]{new Color(accent.getRGB() & 0xffffff | 0xc8000000,true),new Color(accent.getRGB() & 0xffffff,true)}));
        g.fillRect(0, 0, 1024, 500);
        int cx = 766, cy = 250;
        g.setColor(new Color(16,16,21));
        g.fillOval(cx-198, cy-198, 396, 396);
        g.setPaint(new GradientPaint(cx-170, cy+170, new Color(255,255,255,9),
                                     cx+72, cy-72, new Color(255,255,255,100), true));
        for (int radius=104; radius<196; radius+=5) g.drawOval(cx-radius, cy-radius, radius*2, radius*2);
        g.setColor(accent);
        g.fillOval(cx-100,cy-100,200,200);
        g.setClip(new Ellipse2D.Double(cx-96,cy-96,192,192));
        g.setColor(background);
        g.fillOval(cx-96,cy-96,192,192);
        g.drawImage(icon,cx-96,cy-96,192,192,null);
        g.setClip(null);
        int split=0, middle=name.length()/2;
        for (int i=1; i<name.length()-1; i++)
            if (name.charAt(i)==' ' && (split==0 || Math.abs(i-middle)<Math.abs(split-middle))) split=i;
        String[] lines = split>0 && name.length()>11 ?
            new String[]{name.substring(0,split),name.substring(split+1)} : new String[]{name};
        int size=76;
        for (; size>14; size--) {
            g.setFont(font.deriveFont(Font.BOLD, (float)size));
            boolean fits=true;
            for (String line: lines) if (g.getFontMetrics().stringWidth(line)>454) fits=false;
            if (fits) break;
        }
        int top = 258 - (lines.length-1)*size/2;
        g.setColor(accent);
        for(int i=0; i<30; i++){
            int h=(int)(5+36*Math.abs(Math.sin(i*.71)*Math.cos(i*.19)));
            g.fillRoundRect(79+8*i,top-size-39-h/2,4,h,4,4);
        }
        g.setColor(ink);
        for(String line: lines) {
            g.drawString(line,76,top);
            top += size+3;
        }
        g.dispose();
        ImageIO.write(banner, "png", new File(store, "feature-graphic.png"));
    }
}
