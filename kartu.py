import os

# 1. Definisi bentuk kembang (Hearts, Diamonds, Spades, Clubs)
SUITS = {
    'H': { 'color': '#ef4444', 'path': '<path d="M50,25 C50,10 15,10 15,37 C15,63 50,85 50,88 C50,85 85,63 85,37 C85,10 50,10 50,25 Z" fill="#ef4444"/>' },
    'D': { 'color': '#ef4444', 'path': '<path d="M50,12 L85,50 L50,88 L15,50 Z" fill="#ef4444"/>' },
    'S': { 'color': '#1f2937', 'path': '<path d="M50,12 C50,12 85,42 85,63 C85,80 70,85 55,80 L56,90 L44,90 L45,80 C30,85 15,80 15,63 C15,42 50,12 50,12 Z" fill="#1f2937"/>' },
    'C': { 'color': '#1f2937', 'path': '<path d="M50,40 C56.6,40 62,34.6 62,28 C62,21.4 56.6,16 50,16 C43.4,16 38,21.4 38,28 C38,34.6 43.4,40 50,40 Z M33,62 C39.6,62 45,56.6 45,50 C45,43.4 39.6,38 33,38 C26.4,38 21,43.4 21,50 C21,56.6 26.4,62 33,62 Z M67,62 C73.6,62 79,56.6 79,50 C79,43.4 73.6,38 67,38 C60.4,38 55,43.4 55,50 C55,56.6 60.4,62 67,62 Z M46,55 L43,84 L57,84 L54,55 Z" fill="#1f2937"/>' }
}

RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K']

# Buat folder penyimpanan
os.makedirs('cards', exist_ok=True)

def save_card(filename, content):
    with open(f"cards/{filename}", "w", encoding="utf-8") as f:
        f.write(content)

# 2. Generator untuk 52 Kartu Standar
for suit_code, suit in SUITS.items():
    color = suit['color']
    suit_path = suit['path']
    for rank in RANKS:
        center_graphic = f'<g transform="translate(50, 90) scale(1.0)">{suit_path}</g>' if rank in ['A'] or rank.isdigit() else f'<text x="100" y="160" font-family="sans-serif" font-weight="bold" font-size="50" fill="{color}" text-anchor="middle">{rank}</text>'
        
        svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 280" width="200" height="280">
    <style>.rank-text {{ font-family: system-ui, -apple-system, sans-serif; font-weight: 900; font-size: 26px; }}</style>
    <rect x="2" y="2" width="196" height="276" rx="14" fill="#ffffff" stroke="#e5e7eb" stroke-width="3"/>
    <text x="20" y="42" fill="{color}" class="rank-text">{rank}</text>
    <g transform="translate(20, 50) scale(0.28)">{suit_path}</g>
    {center_graphic}
    <g transform="translate(200, 280) rotate(180)">
        <text x="20" y="42" fill="{color}" class="rank-text">{rank}</text>
        <g transform="translate(20, 50) scale(0.28)">{suit_path}</g>
    </g>
</svg>'''
        save_card(f"{suit_code}_{rank}.svg", svg)

# 3. Generator untuk 2 Kartu Joker (Tuyul)
for is_red in [True, False]:
    color = '#ef4444' if is_red else '#1f2937'
    name = "Joker_Red.svg" if is_red else "Joker_Black.svg"
    joker_svg = f'''<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 280" width="200" height="280">
    <style>.j-text {{ font-family: system-ui, sans-serif; font-weight: 900; font-size: 16px; letter-spacing: 3px; }}</style>
    <rect x="2" y="2" width="196" height="276" rx="14" fill="#ffffff" stroke="{color}" stroke-width="3" stroke-dasharray="6,4"/>
    <text x="18" y="35" fill="{color}" class="j-text" transform="rotate(90, 18, 35)">JOKER</text>
    <text x="182" y="245" fill="{color}" class="j-text" transform="rotate(-90, 182, 245)">JOKER</text>
    <g transform="translate(0, 10)">
        <circle cx="100" cy="120" r="35" fill="none" stroke="{color}" stroke-width="4"/>
        <path d="M 65 120 Q 52 110 63 102 M 135 120 Q 148 110 137 102" fill="none" stroke="{color}" stroke-width="3"/>
        <path d="M 80 112 Q 88 105 92 115 M 120 112 Q 112 105 108 115" fill="none" stroke="{color}" stroke-width="3"/>
        <circle cx="87" cy="116" r="3" fill="{color}"/><circle cx="113" cy="116" r="3" fill="{color}"/>
        <path d="M 80 132 Q 100 155 120 132" fill="none" stroke="#ef4444" stroke-width="4" stroke-linecap="round"/>
    </g>
</svg>'''
    save_card(name, joker_svg)

print("Berhasil membuat 54 file SVG di dalam folder 'cards/'!")